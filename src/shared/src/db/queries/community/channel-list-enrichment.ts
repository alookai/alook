import { and, desc, eq, gt, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { alias } from "drizzle-orm/sqlite-core";
import {
  accountChannelCursor,
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityServerMember,
} from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { workThreadMeta } from "../../work-threads-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { createBatchPlan, runBatch, runBatchDynamic } from "../../batch";
import {
  buildAccountBlockedPeerIdsQuery,
  buildAccountHomeChannelsWithCursorQuery,
  buildAccountTopLevelChannelsWithMetaQuery,
  foldAccountDiscovery,
} from "../../../community/kernel/discovery";
import { buildUserChannelAccessAndOverridesQuery } from "./channel";
import { buildUnreadMentionsBatchQuery, listUnreadMentions } from "./mention";
import { jsonTextSet } from "../json-set";
import { formatCanonicalMessageRef, type ChannelListLastMessage } from "../../../community/cli-contract";
import { parseRawEmbedsArray } from "../../../community/decision-card";
import { formatAgentSender } from "./agent-notice-ref";

export const CHANNEL_LIST_SNIPPET_MAX_CHARS = 160;
const UNREAD_SCAN_WINDOW = 200;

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
  parentMessageSeq?: number | null;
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

export function formatChannelListSnippet(
  content: string,
  type?: string | null,
  embeds?: string | null,
  hasAttachment = false,
): string {
  const normalized = content.replace(/\s+/g, " ").trim();
  if (!normalized) {
    if (type === "question") return "[question]";
    if (hasAttachment) return "[attachment]";
    return embeds && embeds !== "[]" ? "[embed]" : "";
  }
  const chars = Array.from(normalized);
  return chars.length <= CHANNEL_LIST_SNIPPET_MAX_CHARS
    ? normalized
    : `${chars.slice(0, CHANNEL_LIST_SNIPPET_MAX_CHARS - 1).join("")}…`;
}

function isOwnReplyMessage(
  msg: { authorId: string; authorRole: string },
  userId: string,
  channelType: string,
  channelCreatorId: string | null,
): boolean {
  if (msg.authorId !== userId) return false;
  return !(
    channelType === "work_thread"
    && channelCreatorId === userId
    && msg.authorRole === "work_agent"
  );
}

/**
 * Batch-enriches a bounded list of authorized channels with `last`, bounded `unread`,
 * and `unrepliedMention` / `unrepliedMentionRef` using `json_each` + indexed seeks only.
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
      authorRole: communityMessage.authorRole, authorId: communityMessage.authorId,
      authorName: user.name, authorDiscriminator: user.discriminator,
      hasAttachment: sql<number | null>`(
        SELECT 1 FROM community_message_attachment AS ma WHERE ma.message_id = ${communityMessage.id} LIMIT 1
      )`.as("has_attachment"),
    })
    .from(latestSeqSub)
    .innerJoin(communityMessage, and(eq(communityMessage.channelId, latestSeqSub.channelId), eq(communityMessage.seq, latestSeqSub.latestSeq)))
    .leftJoin(user, and(eq(user.id, communityMessage.authorId), isNull(user.deletedAt)));

  const mentionIds = jsonTextSet(db, channelIds).as("cl_mention_ids");
  const latestMentionsQuery = db
    .select({
      channelId: sql<string>`${mentionIds.value}`.as("channel_id"),
      latestMentionSeq: sql<number | null>`(
        SELECT cm.message_seq FROM community_mention AS cm
        INNER JOIN community_message AS mm ON mm.id = cm.message_id
        WHERE cm.user_id = ${userId} AND cm.channel_id = ${mentionIds.value} AND cm.kind = 'mention'
          AND cm.message_seq IS NOT NULL AND mm.deleted_at IS NULL
          AND COALESCE(mm.type, 'default') != 'system' AND mm.author_id != ${userId}
        ORDER BY cm.message_seq DESC LIMIT 1
      )`.as("latest_mention_seq"),
    })
    .from(mentionIds);

  const cursorIds = jsonTextSet(db, channelIds).as("cl_cursor_ids");
  const cursorsQuery = db
    .select({
      channelId: sql<string>`${communityChannel.id}`.as("channel_id"),
      channelType: communityChannel.type, creatorId: communityChannel.creatorId, serverId: communityChannel.serverId,
      readMessageId: accountChannelCursor.readMessageId,
      lastReadSeq: accountChannelCursor.readSeq,
      floorSeq: accountChannelCursor.floorSeq,
      nextSeq: communityChannel.lastSeq,
      addedAt: communityChannelMember.addedAt, joinedAt: communityServerMember.joinedAt,
    })
    .from(cursorIds)
    .innerJoin(communityChannel, eq(communityChannel.id, cursorIds.value))
    .leftJoin(
      accountChannelCursor,
      and(
        eq(accountChannelCursor.accountId, userId),
        eq(accountChannelCursor.channelId, communityChannel.id),
      ),
    )
    .leftJoin(
      communityChannelMember,
      and(
        eq(communityChannelMember.channelId, communityChannel.id),
        eq(communityChannelMember.userId, userId),
        sql`${communityChannelMember.relation} = 'access'`,
      ),
    )
    .leftJoin(communityServerMember, and(eq(communityServerMember.serverId, communityChannel.serverId), eq(communityServerMember.userId, userId)));

  const [latestRows, mentionRows, cursorRows] = await runBatch(db, [latestMessagesQuery, latestMentionsQuery, cursorsQuery]);
  const latestByChannel = new Map(latestRows.map((r) => [r.channelId, r]));
  const cursorByChannel = new Map(cursorRows.map((r) => [r.channelId, r]));
  const latestMentionSeqByChannel = new Map<string, number>();
  for (const r of mentionRows) if (r.latestMentionSeq != null) latestMentionSeqByChannel.set(r.channelId, Number(r.latestMentionSeq));

  const unreadSpecs: Array<{ c: string; lo: number; hi: number; at: string }> = [];
  const mentionReplySpecs: Array<{ c: string; m: number; hi: number }> = [];
  const confirmedUnreplied = new Map<string, number>();

  for (const channelId of channelIds) {
    const latest = latestByChannel.get(channelId);
    if (!latest) continue;
    const cursor = cursorByChannel.get(channelId);
    const channelType = cursor?.channelType ?? targetById.get(channelId)!.type;
    const lastReadSeq = Math.max(cursor?.lastReadSeq ?? 0, cursor?.floorSeq ?? 0);

    if (cursor?.readMessageId || (cursor?.floorSeq ?? 0) > 0) {
      if (latest.seq > lastReadSeq && (cursor?.nextSeq === 0 || (cursor?.nextSeq ?? 0) > lastReadSeq)) {
        unreadSpecs.push({ c: channelId, lo: Math.max(lastReadSeq, latest.seq - UNREAD_SCAN_WINDOW), hi: latest.seq, at: "" });
      }
    } else if (latest.seq > 0) {
      const joinBaseline = channelType === "dm" ? "" : (cursor?.addedAt ?? cursor?.joinedAt ?? "");
      if (!joinBaseline || latest.createdAt > joinBaseline) {
        unreadSpecs.push({ c: channelId, lo: Math.max(0, latest.seq - UNREAD_SCAN_WINDOW), hi: latest.seq, at: joinBaseline });
      }
    }

    const mentionSeq = latestMentionSeqByChannel.get(channelId);
    if (mentionSeq !== undefined) {
      const own = isOwnReplyMessage(latest, userId, channelType, cursor?.creatorId ?? null);
      if (!own && latest.seq === mentionSeq) confirmedUnreplied.set(channelId, mentionSeq);
      else if (!own && latest.seq > mentionSeq) mentionReplySpecs.push({ c: channelId, m: mentionSeq, hi: latest.seq });
    }
  }

  const wave2: BatchItem<"sqlite">[] = [];
  let unreadIdx = -1;
  let mentionReplyIdx = -1;
  const liveMsgCond = and(isNull(communityMessage.deletedAt), sql`COALESCE(${communityMessage.type}, 'default') != 'system'`);
  const unreadSenderCond = or(
    ne(communityMessage.authorId, userId),
    and(
      eq(communityChannel.type, "work_thread"),
      eq(communityChannel.creatorId, userId),
      eq(communityMessage.authorRole, "work_agent"),
    ),
  );

  if (unreadSpecs.length > 0) {
    unreadIdx = wave2.length;
    const specSet = db
      .select({
        channelId: sql<string>`CAST(json_extract(value, '$.c') AS TEXT)`.as("spec_channel_id"),
        minSeq: sql<number>`CAST(json_extract(value, '$.lo') AS INTEGER)`.as("spec_min_seq"),
        maxSeq: sql<number>`CAST(json_extract(value, '$.hi') AS INTEGER)`.as("spec_max_seq"),
        afterAt: sql<string>`CAST(json_extract(value, '$.at') AS TEXT)`.as("spec_after_at"),
      })
      .from(sql`json_each(${JSON.stringify(unreadSpecs)})`)
      .as("cl_unread_specs");
    wave2.push(
      db.select({ channelId: communityChannel.id, unreadCount: sql<number>`COUNT(*)`.mapWith(Number).as("unread_count") })
        .from(specSet)
        .innerJoin(communityChannel, eq(communityChannel.id, specSet.channelId))
        .innerJoin(communityMessage, and(
          eq(communityMessage.channelId, communityChannel.id),
          gt(communityMessage.seq, specSet.minSeq),
          lte(communityMessage.seq, specSet.maxSeq),
          gt(communityMessage.createdAt, specSet.afterAt),
          liveMsgCond, unreadSenderCond,
        ))
        .groupBy(communityChannel.id),
    );
  }

  if (mentionReplySpecs.length > 0) {
    mentionReplyIdx = wave2.length;
    const replySpecSet = db
      .select({
        channelId: sql<string>`CAST(json_extract(value, '$.c') AS TEXT)`.as("reply_channel_id"),
        mentionSeq: sql<number>`CAST(json_extract(value, '$.m') AS INTEGER)`.as("reply_mention_seq"),
        maxSeq: sql<number>`CAST(json_extract(value, '$.hi') AS INTEGER)`.as("reply_max_seq"),
      })
      .from(sql`json_each(${JSON.stringify(mentionReplySpecs)})`)
      .as("cl_mention_reply_specs");
    wave2.push(
      db.select({
        channelId: sql<string>`${communityChannel.id}`.as("channel_id"),
        replySeq: sql<number | null>`(
          SELECT rm.seq FROM community_message AS rm
          WHERE rm.channel_id = ${communityChannel.id}
            AND rm.seq > ${replySpecSet.mentionSeq}
            AND rm.seq <= ${replySpecSet.maxSeq}
            AND rm.deleted_at IS NULL
            AND COALESCE(rm.type, 'default') != 'system'
            AND rm.author_id = ${userId}
            AND NOT (
              ${communityChannel.type} = 'work_thread'
              AND ${communityChannel.creatorId} = ${userId}
              AND rm.author_role = 'work_agent'
            )
          ORDER BY rm.seq DESC LIMIT 1
        )`.as("reply_seq"),
      })
        .from(replySpecSet)
        .innerJoin(communityChannel, eq(communityChannel.id, replySpecSet.channelId)),
    );
  }

  const unreadByChannel = new Map<string, number>();
  if (wave2.length > 0) {
    const wave2Results = await runBatchDynamic(db, wave2);
    if (unreadIdx >= 0) {
      for (const row of wave2Results[unreadIdx] as Array<{ channelId: string; unreadCount: number }>) {
        unreadByChannel.set(row.channelId, Number(row.unreadCount ?? 0));
      }
    }
    if (mentionReplyIdx >= 0) {
      for (const row of wave2Results[mentionReplyIdx] as Array<{ channelId: string; replySeq: number | null }>) {
        const mentionSeq = latestMentionSeqByChannel.get(row.channelId);
        if (mentionSeq !== undefined && row.replySeq == null) confirmedUnreplied.set(row.channelId, mentionSeq);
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
          text: formatChannelListSnippet(latest.content, latest.type, latest.embeds, Boolean(latest.hasAttachment)),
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

export function buildParticipatingActiveThreadsQuery(db: Database, userId: string) {
  const openerMsg = alias(communityMessage, "cl_part_thread_opener");
  return db
    .select({
      ...ACTIVE_THREAD_SELECT,
      parentMessageSeq: sql<number | null>`${openerMsg.seq}`.as("cl_part_parent_seq"),
    })
    .from(communityChannelMember)
    .innerJoin(communityChannel, activeThreadJoinCond(communityChannelMember.channelId))
    .leftJoin(openerMsg, eq(openerMsg.id, communityChannel.parentMessageId))
    .where(and(eq(communityChannelMember.userId, userId), sql`${communityChannelMember.relation} = 'notify'`));
}

export async function listParticipatingActiveThreadsForUser(db: Database, userId: string): Promise<ParticipatingActiveThreadRow[]> {
  const rows = await buildParticipatingActiveThreadsQuery(db, userId);
  return rows.flatMap((r) => (r.parentChannelId !== null ? [{ ...r, parentChannelId: r.parentChannelId }] : []));
}

/**
 * Single Wave-2 D1 batch discovery for `GET /api/community/servers/channels?view=recent`:
 * collapses servers, visible top-level channels + category privacy, home DMs/group DMs,
 * owned work threads, participating active threads (with opener seq), and unread mentions
 * into one batched round-trip (eliminating serial server/category/mention/opener waves).
 */
export async function batchDiscoverGlobalRecentChannels(
  db: Database,
  userId: string,
  limit: number,
) {
  const plan = createBatchPlan();
  const topSlot = plan.add(buildAccountTopLevelChannelsWithMetaQuery(db, userId));
  const memSlot = plan.add(buildUserChannelAccessAndOverridesQuery(db, userId));
  const homeSlot = plan.add(buildAccountHomeChannelsWithCursorQuery(db, userId, { includeWorkThreads: true }));
  const blockedSlot = plan.add(buildAccountBlockedPeerIdsQuery(db, userId));
  const partThreadSlot = plan.add(buildParticipatingActiveThreadsQuery(db, userId));
  const actorSlot = plan.add(
    db
      .select({
        isBot: user.isBot,
        deletedAt: user.deletedAt,
        ownerUserId: user.ownerUserId,
        botActive: communityBotBinding.isActive,
      })
      .from(user)
      .leftJoin(communityBotBinding, eq(communityBotBinding.userId, user.id))
      .where(eq(user.id, userId))
      .limit(1),
  );
  const ownerWtSlot = plan.add(
    db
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
      .where(and(eq(workThreadMeta.ownerUserId, userId), isNull(workThreadMeta.archivedAt)))
      .orderBy(desc(workThreadMeta.updatedAt)),
  );
  const botWtSlot = plan.add(
    db
      .select({
        channelId: communityChannel.id,
        title: communityChannel.name,
        creatorId: communityChannel.creatorId,
        updatedAt: workThreadMeta.updatedAt,
      })
      .from(communityChannelMember)
      .innerJoin(
        communityChannel,
        and(
          eq(communityChannel.id, communityChannelMember.channelId),
          eq(communityChannel.type, "work_thread"),
        ),
      )
      .innerJoin(workThreadMeta, eq(workThreadMeta.channelId, communityChannel.id))
      .where(
        and(
          eq(communityChannelMember.userId, userId),
          eq(communityChannelMember.relation, "access"),
          isNull(workThreadMeta.archivedAt),
        ),
      ),
  );
  const mentionSlot = plan.add(buildUnreadMentionsBatchQuery(db, userId, limit + 1));

  const res = await plan.execute(db);
  const discovery = foldAccountDiscovery(
    userId,
    res.get(topSlot),
    res.get(memSlot),
    res.get(homeSlot),
    [],
    [],
    res.get(blockedSlot),
  );
  const participatingThreads: ParticipatingActiveThreadRow[] = res
    .get(partThreadSlot)
    .flatMap((r) => (r.parentChannelId !== null ? [{ ...r, parentChannelId: r.parentChannelId }] : []));
  const actor = res.get(actorSlot)[0];
  const allowedCreatorId =
    !actor || actor.deletedAt !== null
      ? null
      : actor.isBot
        ? actor.botActive && actor.ownerUserId
          ? actor.ownerUserId
          : null
        : userId;
  const workThreads =
    !allowedCreatorId
      ? []
      : allowedCreatorId === userId
        ? res.get(ownerWtSlot).map((r) => ({
            channelId: r.channelId,
            title: r.title ?? "",
            updatedAt: r.updatedAt,
          }))
        : res
            .get(botWtSlot)
            .filter((r) => r.creatorId === allowedCreatorId)
            .map((r) => ({
              channelId: r.channelId,
              title: r.title ?? "",
              updatedAt: r.updatedAt,
            }))
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const visibleAnchorIds = [
    ...discovery.visibleTopLevelChannels.filter((ch) => !ch.archived).map((ch) => ch.id),
    ...discovery.groupDmChannelIds,
    ...discovery.dmChannelIds,
    ...workThreads.map((wt) => wt.channelId),
  ];
  const visibleAnchorSet = new Set(visibleAnchorIds);
  const rawMentions = res.get(mentionSlot);
  const filteredMentions = rawMentions.filter((r) =>
    visibleAnchorSet.has(r.channelParentChannelId ?? r.msgChannelId),
  );
  const unreadMentionChannelIds =
    rawMentions.length > limit && filteredMentions.length < limit && visibleAnchorIds.length > 0
      ? new Set(
          (await listUnreadMentions(db, userId, { limit, visibleAnchorChannelIds: visibleAnchorIds })).map(
            (r) => r.message.channelId,
          ),
        )
      : new Set(filteredMentions.slice(0, limit).map((r) => r.msgChannelId));

  return {
    discovery,
    participatingThreads,
    workThreads,
    unreadMentionChannelIds,
  };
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

import {
  eq, ne, and, asc, desc, gt, gte, isNotNull, isNull, lt, lte, or, sql, inArray,
  type GetColumnData, type SQLWrapper,
} from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityChannel,
  communityMessage,
  communityChannelMember,
  communityMessageMark,
  communityMessageTag,
  communityServerMember,
  communityUserProfile,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatch, runBatchDynamic } from "../../batch";
import { jsonTextSet } from "../json-set";
import { createAuthorVisibleBotPlan } from "./channel-readable-sql";
import { mapMessageMarkRow, type MessageMarkRow } from "./mark";
import { isNotSystemMessageSql } from "./system-message-sql";
import { JOINED_PROFILE_EXTRA_COLUMNS, type JoinedResourceProfileRow } from "./user-profile";
import type { CommunityMessagePosition } from "../../../community/resources";
import { appendMessage } from "../../../community/kernel/append";
import type { KernelAppendMessageCommand, KernelMessageRecord } from "../../../community/kernel/types";
import {
  isMessageAttachmentConflict, isMessagePageConflict,
  type InsertedMessageAuthorProfile,
} from "./message-insert-helpers";

export { isMessageAttachmentConflict, isMessagePageConflict, type InsertedMessageAuthorProfile };
import { createLogger } from "../../../logger";
import { chunk, D1_MAX_IN_PARAMS } from "../chunk";

const DEFAULT_LIMIT = 50;

const log = createLogger({ service: "community-queries" });

function safeParseEmbeds(raw: string | null, messageId: string): unknown | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch (err) {
    log.warn("embeds_parse_failed", { messageId, err });
    return undefined;
  }
}

export type CreateMessageData = Omit<
  KernelAppendMessageCommand,
  | "authorKind"
  | "extraStatements"
  | "attachmentUploadScope"
  | "expectedSeq"
  | "advanceAuthorRead"
  | "skipNoncePrecheck"
  | "rethrowNonceConflict"
> & {
  authorKind?: "human" | "bot";
  extraStatements?: unknown[];
  attachmentUploadScope?: "bot";
  skipAuthorWatermark?: boolean;
};

export type CreatedMessageRow = KernelMessageRecord & {
  readStateRevision?: number;
  authorProfile?: InsertedMessageAuthorProfile;
  updatedChannelMetrics?: { messageCount: number; lastMessageAt: string | null };
  joinedParticipantUserIds: string[];
  createdThread?: { id: string; name: string; createdAt: string };
};

export async function createMessage(
  db: Database,
  data: CreateMessageData & { expectedSeq?: undefined; initialSeq?: number }
): Promise<CreatedMessageRow>;
export async function createMessage(
  db: Database,
  data: CreateMessageData & { expectedSeq: number; initialSeq?: undefined }
): Promise<CreatedMessageRow | null>;
export async function createMessage(
  db: Database,
  data: CreateMessageData & { expectedSeq?: number; initialSeq?: number },
): Promise<CreatedMessageRow | null> {
  const { skipAuthorWatermark, extraStatements, ...rest } = data;
  const authorIsHuman = data.authorKind === "human";
  const result = await appendMessage(db, {
    ...rest,
    authorKind: authorIsHuman ? "human" : "bot",
    attachmentUploadScope: data.attachmentUploadScope ?? (data.authorKind === "bot" ? "bot" : null),
    ...(extraStatements?.length ? { extraStatements: extraStatements as BatchItem<"sqlite">[] } : {}),
    advanceAuthorRead: !skipAuthorWatermark,
    skipNoncePrecheck: true,
    rethrowNonceConflict: true,
  });
  if (result.kind === "unaligned") return null;
  if (result.kind !== "committed") throw new Error(`unexpected createMessage kernel result: ${result.kind}`);
  if (authorIsHuman && !skipAuthorWatermark && result.readStateRevision === null) {
    throw new Error("human author read-state revision missing");
  }
  return {
    ...result.message,
    ...(authorIsHuman && !skipAuthorWatermark ? { readStateRevision: result.readStateRevision! } : {}),
    ...(result.authorProfile ? { authorProfile: result.authorProfile } : {}),
    updatedChannelMetrics: {
      messageCount: result.channelHead.messageCount,
      lastMessageAt: result.channelHead.lastMessageAt,
    },
    joinedParticipantUserIds: result.joinedParticipantUserIds ?? [],
    createdThread: result.createdThread,
  };
}

export const messageProjection = {
  id: communityMessage.id,
  authorId: communityMessage.authorId,
  authorRole: communityMessage.authorRole,
  content: communityMessage.content,
  type: communityMessage.type,
  mentionType: communityMessage.mentionType,
  replyToId: communityMessage.replyToId,
  embeds: communityMessage.embeds,
  createdAt: communityMessage.createdAt,
  deletedAt: communityMessage.deletedAt,
  channelId: communityMessage.channelId,
  authorName: user.name,
  authorImage: user.image,
  authorAvatarVersion: user.avatarVersion,
  authorOwnerUserId: user.ownerUserId,
} as const;

export const listedMessageProjection = {
  ...messageProjection,
  seq: communityMessage.seq,
  friendshipId: communityMessage.friendshipId,
  clientNonce: communityMessage.clientNonce,
  authorEmail: user.email,
} as const;

export type ListedMessageRow = Omit<{
  [K in keyof typeof listedMessageProjection]: GetColumnData<typeof listedMessageProjection[K]>
}, "embeds"> & { embeds: unknown };

export function parseEmbeds<T extends { id: string; embeds: string | null }>(row: T) {
  const { embeds, ...rest } = row;
  return { ...rest, embeds: safeParseEmbeds(embeds, row.id) };
}

function selectListedMessages(db: Database, tag?: string) {
  const base = db
    .select(listedMessageProjection)
    .from(communityMessage)
    .innerJoin(user, eq(communityMessage.authorId, user.id));
  return tag
    ? base.innerJoin(communityMessageTag, and(eq(communityMessageTag.messageId, communityMessage.id), eq(communityMessageTag.tag, tag)))
    : base;
}

export function messageCursorCondition(
  cursor: { createdAt: string | SQLWrapper; id: string | SQLWrapper },
  dir: "lt" | "gt" | "gte",
) {
  const isOlder = dir === "lt";
  const idCmp = dir === "lt"
    ? lt(communityMessage.id, cursor.id)
    : dir === "gt"
      ? gt(communityMessage.id, cursor.id)
      : or(gt(communityMessage.id, cursor.id), eq(communityMessage.id, cursor.id))!;
  return and(
    (isOlder ? lte : gte)(communityMessage.createdAt, cursor.createdAt),
    or(
      (isOlder ? lt : gt)(communityMessage.createdAt, cursor.createdAt),
      and(eq(communityMessage.createdAt, cursor.createdAt), idCmp),
    )!,
  )!;
}

export async function listMessages(
  db: Database,
  opts: {
    channelId: string;
    cursor?: { createdAt: string; id: string };
    limit?: number;
    tag?: string;
  }
) {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const where = opts.cursor
    ? and(eq(communityMessage.channelId, opts.channelId), messageCursorCondition(opts.cursor, "lt"))
    : eq(communityMessage.channelId, opts.channelId);
  const rows = await selectListedMessages(db, opts.tag)
    .where(where)
    .orderBy(desc(communityMessage.createdAt), desc(communityMessage.id))
    .limit(limit);
  return rows.map(parseEmbeds);
}

export async function listMessagesAround(
  db: Database,
  opts: {
    channelId: string;
    anchor: { createdAt: string; id: string };
    limit?: number;
    tag?: string;
  }
): Promise<{
  older: ListedMessageRow[];
  newer: ListedMessageRow[];
  hasMoreOlder: boolean;
  hasMoreNewer: boolean;
}> {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const olderHalf = Math.ceil(limit / 2);
  const newerHalf = Math.floor(limit / 2);
  const channelCond = eq(communityMessage.channelId, opts.channelId);

  const [olderRows, newerRows] = await runBatch(db, [
    selectListedMessages(db, opts.tag)
      .where(and(channelCond, messageCursorCondition(opts.anchor, "lt")))
      .orderBy(desc(communityMessage.createdAt), desc(communityMessage.id))
      .limit(olderHalf + 1),
    selectListedMessages(db, opts.tag)
      .where(and(channelCond, messageCursorCondition(opts.anchor, "gte")))
      .orderBy(asc(communityMessage.createdAt), asc(communityMessage.id))
      .limit(newerHalf + 2),
  ]);

  const hasMoreOlder = olderRows.length > olderHalf;
  const older = (hasMoreOlder ? olderRows.slice(0, olderHalf) : olderRows).map(parseEmbeds);
  const newerBudget = newerHalf + 1;
  const hasMoreNewer = newerRows.length > newerBudget;
  const newer = (hasMoreNewer ? newerRows.slice(0, newerBudget) : newerRows).map(parseEmbeds);
  return { older, newer, hasMoreOlder, hasMoreNewer };
}

export async function listMessagesSince(
  db: Database,
  opts: {
    channelId: string;
    since: { createdAt: string; id: string };
    limit?: number;
    tag?: string;
  }
): Promise<ListedMessageRow[]> {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const rows = await selectListedMessages(db, opts.tag)
    .where(and(eq(communityMessage.channelId, opts.channelId), messageCursorCondition(opts.since, "gt")))
    .orderBy(asc(communityMessage.createdAt), asc(communityMessage.id))
    .limit(limit + 1);
  return rows.map(parseEmbeds);
}

export async function getLatestMessageSeq(
  db: Database,
  target: { channelId: string }
): Promise<number> {
  const rows = await db
    .select({ lastSeq: communityChannel.lastSeq })
    .from(communityChannel)
    .where(eq(communityChannel.id, target.channelId))
    .limit(1);
  return rows[0]?.lastSeq ?? 0;
}

/**
 * Batched form of `getLatestMessage` for the mass mark-read path.
 *
 * Returns one row per channel that HAS messages — empty channels are omitted
 * from the output. That omission is load-bearing: the invariant forbids
 * writing a read-state row without a `lastReadMessageId`, so the caller must
 * be able to tell "no message → no write" from a single lookup.
 *
 * — one SQL round-trip regardless of channel count.
 */
export async function getLatestMessagesByChannelIds(
  db: Database,
  channelIds: string[]
): Promise<Array<{ channelId: string; id: string; createdAt: string; seq: number }>> {
  const uniqueIds = [...new Set(channelIds)];
  if (uniqueIds.length === 0) return [];

  const encodedChannelIds = JSON.stringify(uniqueIds);
  const targetChannelId = sql<string>`CAST(latest_target.value AS TEXT)`;
  const latestDates = db
    .select({
      channelId: targetChannelId.as("latest_channel_id"),
      maxCreatedAt: sql<string | null>`(SELECT MAX(latest_m.created_at) FROM ${communityMessage} AS latest_m WHERE latest_m.channel_id = ${targetChannelId})`.as("max_created_at"),
    })
    .from(sql`json_each(${encodedChannelIds}) AS latest_target`)
    .as("latest_dates");

  const rows = await db
    .select({
      channelId: communityMessage.channelId,
      id: communityMessage.id,
      createdAt: communityMessage.createdAt,

      seq: communityMessage.seq,
    })
    .from(latestDates)
    .innerJoin(
      communityMessage,
      and(
        eq(communityMessage.channelId, latestDates.channelId),
        eq(communityMessage.createdAt, latestDates.maxCreatedAt)
      )
    );

  // Deduplicate on channelId: two messages in the same channel could share an
  // exact `createdAt` (millisecond collisions on batched inserts). Pick the
  // greater id — mirrors the `desc(createdAt), desc(id)` order used by
  // `getLatestMessage` so single-vs-batched callers agree.
  const bestByChannel = new Map<string, { channelId: string; id: string; createdAt: string; seq: number }>();
  for (const r of rows) {
    if (!r.channelId) continue;
    const existing = bestByChannel.get(r.channelId);
    if (!existing || r.id > existing.id) {
      bestByChannel.set(r.channelId, {
        channelId: r.channelId,
        id: r.id,
        createdAt: r.createdAt,
        seq: r.seq,
      });
    }
  }
  return Array.from(bestByChannel.values());
}

/**
 * Look up a single message by (channel-or-DM scope, seq). `seq === 0` is the
 * legacy pre-migration sentinel — callers must reject it before calling this
 * (see `resolve`/`bumpReadCursor` routes), it is never a real, addressable
 * message.
 */
export async function getMessageByChannelAndSeq(
  db: Database,
  target: { channelId: string },
  seq: number
) {
  const rows = await db
    .select({
      id: communityMessage.id,
      authorId: communityMessage.authorId,
      content: communityMessage.content,
      createdAt: communityMessage.createdAt,
      channelId: communityMessage.channelId,
      seq: communityMessage.seq,
      replyToId: communityMessage.replyToId,
      type: communityMessage.type,
      embeds: communityMessage.embeds,
      deletedAt: communityMessage.deletedAt,
    })
    .from(communityMessage)
    .where(and(eq(communityMessage.channelId, target.channelId), eq(communityMessage.seq, seq)));
  return rows[0] ?? null;
}

export type RawSeqMessage = {
  id: string;
  authorId: string;
  content: string;
  createdAt: string;
  channelId: string;
  seq: number;
  replyToId: string | null;
  type?: string | null;
  embeds?: unknown;
};

export const SEQ_MESSAGE_COLUMNS = {
  id: communityMessage.id,
  authorId: communityMessage.authorId,
  content: communityMessage.content,
  createdAt: communityMessage.createdAt,
  channelId: communityMessage.channelId,
  seq: communityMessage.seq,
  replyToId: communityMessage.replyToId,
  type: communityMessage.type,
  embeds: communityMessage.embeds,
} as const;

export async function listMessagesBySeq(
  db: Database,
  target: { channelId: string },
  opts: { before?: number; after?: number; around?: number; limit?: number },
): Promise<{ items: RawSeqMessage[]; hasMore: boolean; latestSeq?: number }> {
  const limit = Math.min(opts.limit ?? 50, 200);
  const scopeCond = and(
    eq(communityMessage.channelId, target.channelId),
    isNull(communityMessage.deletedAt),
    isNotSystemMessageSql(communityMessage.type),
  );
  const positiveSeq = gt(communityMessage.seq, 0);
  const q = (cond: ReturnType<typeof and>, order?: ReturnType<typeof asc>, n?: number) => {
    const base = db.select(SEQ_MESSAGE_COLUMNS).from(communityMessage).where(cond);
    const ord = order ? base.orderBy(order) : base;
    return n !== undefined ? ord.limit(n) : ord;
  };
  const latestOf = (list: RawSeqMessage[]) => list[list.length - 1]?.seq;

  if (opts.around !== undefined) {
    const half = Math.floor(limit / 2);
    const [at, before, after] = await runBatch(db, [
      q(and(scopeCond, positiveSeq, eq(communityMessage.seq, opts.around))),
      q(and(scopeCond, positiveSeq, lt(communityMessage.seq, opts.around)), desc(communityMessage.seq), half + 1),
      q(and(scopeCond, gt(communityMessage.seq, Math.max(0, opts.around))), asc(communityMessage.seq), limit - half + 1),
    ]);
    const bLim = Math.floor((limit - (at.length > 0 ? 1 : 0)) / 2);
    const aLim = limit - (at.length > 0 ? 1 : 0) - bLim;
    const items = [...before.slice(0, bLim).reverse(), ...at, ...after.slice(0, aLim)];
    return { items, hasMore: before.length > bLim || after.length > aLim, latestSeq: latestOf(items) };
  }

  const raw =
    opts.after !== undefined
      ? await q(and(scopeCond, gt(communityMessage.seq, Math.max(0, opts.after))), asc(communityMessage.seq), limit + 1)
      : (
          await q(
            opts.before !== undefined ? and(scopeCond, positiveSeq, lt(communityMessage.seq, opts.before)) : and(scopeCond, positiveSeq),
            desc(communityMessage.seq),
            limit + 1,
          )
        ).reverse();
  const hasMore = raw.length > limit;
  const items = hasMore ? (opts.after !== undefined ? raw.slice(0, limit) : raw.slice(raw.length - limit)) : raw;
  return { items, hasMore, latestSeq: latestOf(items) };
}

export async function getFirstPeerMessageAfterSeq(
  db: Database,
  target: { channelId: string; viewerId: string; afterSeq: number; throughSeq: number },
): Promise<CommunityMessagePosition | null> {
  const rows = await db
    .select({ id: communityMessage.id, channelId: communityMessage.channelId, seq: communityMessage.seq, authorId: communityMessage.authorId })
    .from(communityMessage)
    .where(and(
      eq(communityMessage.channelId, target.channelId),
      isNull(communityMessage.deletedAt),
      isNotSystemMessageSql(communityMessage.type),
      ne(communityMessage.authorId, target.viewerId),
      gt(communityMessage.seq, target.afterSeq),
      lte(communityMessage.seq, target.throughSeq),
    ))
    .orderBy(asc(communityMessage.seq))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Channel-scoped identity lookup for operations that address a message but do
 * not project it. In particular, blocked-DM mark cleanup must not hydrate
 * unreadable message content into the process just to resolve its id.
 */
export async function getMessageIdentityByChannelAndSeq(
  db: Database,
  target: { channelId: string },
  seq: number,
  opts?: { visibilityForUserId?: string | null; markForUserId?: string | null },
): Promise<{
  id: string;
  channelId: string;
  authorId: string;
  authorIsVisibleBot?: boolean;
  prevMark?: MessageMarkRow | null;
} | null> {
  if (opts?.visibilityForUserId) {
    const authorVis = createAuthorVisibleBotPlan("msg_id_avb", opts.visibilityForUserId, { author: user });
    const baseWhere = and(
      eq(communityMessage.channelId, target.channelId),
      eq(communityMessage.seq, seq),
      isNull(communityMessage.deletedAt),
    );
    if (opts.markForUserId) {
      const [row] = await authorVis.apply(
        db
          .select({
            id: communityMessage.id,
            channelId: communityMessage.channelId,
            authorId: communityMessage.authorId,
            authorIsVisibleBot: authorVis.isVisibleBotSelect.as("author_is_visible_bot"),
            markId: communityMessageMark.id,
            markNote: communityMessageMark.note,
            markFollowing: communityMessageMark.following,
            markBlocked: communityMessageMark.blocked,
            markBlockedBy: communityMessageMark.blockedBy,
            markHold: communityMessageMark.hold,
            markHoldBy: communityMessageMark.holdBy,
            markUpdatedAt: communityMessageMark.updatedAt,
          })
          .from(communityMessage)
          .innerJoin(user, eq(communityMessage.authorId, user.id))
          .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
          .leftJoin(
            communityMessageMark,
            and(
              eq(communityMessageMark.userId, opts.markForUserId),
              eq(communityMessageMark.messageId, communityMessage.id),
            ),
          ),
      )
        .where(baseWhere);
      if (!row) return null;
      return {
        id: row.id,
        channelId: row.channelId,
        authorId: row.authorId,
        authorIsVisibleBot: Boolean(row.authorIsVisibleBot),
        prevMark: row.markId
          ? mapMessageMarkRow({
              id: row.markId,
              note: row.markNote,
              following: row.markFollowing!,
              blocked: row.markBlocked!,
              blockedBy: row.markBlockedBy,
              hold: row.markHold!,
              holdBy: row.markHoldBy,
              updatedAt: row.markUpdatedAt,
            })
          : null,
      };
    }
    const rows = await authorVis.apply(
      db
        .select({
          id: communityMessage.id,
          channelId: communityMessage.channelId,
          authorId: communityMessage.authorId,
          authorIsVisibleBot: authorVis.isVisibleBotSelect.as("author_is_visible_bot"),
        })
        .from(communityMessage)
        .innerJoin(user, eq(communityMessage.authorId, user.id))
        .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId)),
    )
      .where(baseWhere);
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      channelId: row.channelId,
      authorId: row.authorId,
      authorIsVisibleBot: Boolean(row.authorIsVisibleBot),
    };
  }
  const rows = await db
    .select({
      id: communityMessage.id,
      channelId: communityMessage.channelId,
      authorId: communityMessage.authorId,
    })
    .from(communityMessage)
    .where(and(
      eq(communityMessage.channelId, target.channelId),
      eq(communityMessage.seq, seq),
      isNull(communityMessage.deletedAt),
    ));
  return rows[0] ?? null;
}

/**
 * Lean by-id lookup for the unread-wake rebuild path
 * (`buildUnreadWakeCommand`, plan §8/minimal-wake-queue-unread-notice). NO
 * author join and NO message-body selection — a missing/deleted author row
 * must not make an otherwise-real message look missing, and the wake
 * command never carries message content (the daemon prompts `inbox pull`).
 */
type WakeMessageScope = { id: string; seq: number; authorId: string; channelId: string; type: string };

export async function getWakeMessageScopeById(
  db: Database,
  messageId: string
): Promise<WakeMessageScope | null> {
  const rows = await db
    .select({ id: communityMessage.id, seq: communityMessage.seq, authorId: communityMessage.authorId, channelId: communityMessage.channelId, type: communityMessage.type })
    .from(communityMessage)
    .where(and(eq(communityMessage.id, messageId), isNull(communityMessage.deletedAt)))
    .limit(1);
  return rows[0] ?? null;
}

export async function getWakeMessageScopesByIds(
  db: Database,
  messageIds: readonly string[],
): Promise<Map<string, WakeMessageScope>> {
  const uniqueIds = [...new Set(messageIds.filter((id) => id.length > 0))];
  const result = new Map<string, WakeMessageScope>();
  if (uniqueIds.length === 0) return result;
  const rows = await db
    .select({ id: communityMessage.id, seq: communityMessage.seq, authorId: communityMessage.authorId, channelId: communityMessage.channelId, type: communityMessage.type })
    .from(communityMessage)
    .where(
      and(
        uniqueIds.length === 1
          ? eq(communityMessage.id, uniqueIds[0]!)
          : inArray(communityMessage.id, jsonTextSet(db, uniqueIds)),
        isNull(communityMessage.deletedAt),
      ),
    );
  for (const row of rows) result.set(row.id, row);
  return result;
}

export async function getMessage(db: Database, messageId: string) {
  const rows = await db
    .select({ ...messageProjection, seq: communityMessage.seq, friendshipId: communityMessage.friendshipId, authorEmail: user.email })
    .from(communityMessage)
    .innerJoin(user, eq(communityMessage.authorId, user.id))
    .where(eq(communityMessage.id, messageId));
  return rows[0] ? parseEmbeds(rows[0]) : null;
}

export async function getMessageClientNonceForDelivery(
  db: Database,
  messageId: string,
): Promise<string | null> {
  const rows = await db
    .select({ clientNonce: communityMessage.clientNonce })
    .from(communityMessage)
    .where(and(eq(communityMessage.id, messageId), isNull(communityMessage.deletedAt)))
    .limit(1);
  return rows[0]?.clientNonce ?? null;
}

export async function getMessageByAuthorAndNonce(
  db: Database,
  authorId: string,
  nonce: string
) {
  const rows = await db
    .select({ ...messageProjection, seq: communityMessage.seq, clientNonce: communityMessage.clientNonce, authorEmail: user.email })
    .from(communityMessage)
    .innerJoin(user, eq(communityMessage.authorId, user.id))
    .where(and(eq(communityMessage.authorId, authorId), eq(communityMessage.clientNonce, nonce)))
    .limit(1);
  return rows[0] ? parseEmbeds(rows[0]) : null;
}

export async function listMessagesReferencingFriendship(
  db: Database,
  friendshipId: string
): Promise<Array<{ messageId: string; channelId: string; peerUserIds: string[] }>> {
  const msgRows = await db
    .select({ messageId: communityMessage.id, channelId: communityMessage.channelId })
    .from(communityMessage)
    .where(eq(communityMessage.friendshipId, friendshipId));
  if (msgRows.length === 0) return [];

  const channelIds = [...new Set(msgRows.map((r) => r.channelId))];
  const memberRows = await db
    .select({ channelId: communityChannelMember.channelId, userId: communityChannelMember.userId })
    .from(communityChannelMember)
    .where(and(inArray(communityChannelMember.channelId, channelIds), eq(communityChannelMember.relation, "access")));
  const peersByChannel = new Map<string, string[]>();
  for (const m of memberRows) {
    const list = peersByChannel.get(m.channelId) ?? [];
    list.push(m.userId);
    peersByChannel.set(m.channelId, list);
  }

  return msgRows.map((r) => ({
    messageId: r.messageId,
    channelId: r.channelId,
    peerUserIds: peersByChannel.get(r.channelId) ?? [],
  }));
}

export type MessageScope = { channelId: string };

export async function getMessageInScope(db: Database, messageId: string, scope: MessageScope) {
  const rows = await db
    .select({ ...messageProjection, authorEmail: user.email })
    .from(communityMessage)
    .innerJoin(user, eq(communityMessage.authorId, user.id))
    .where(and(eq(communityMessage.id, messageId), eq(communityMessage.channelId, scope.channelId)));
  return rows[0] ? parseEmbeds(rows[0]) : null;
}

export async function getMessagesByIdsInScope(db: Database, ids: string[], scope: MessageScope) {
  return getMessagesByIdsInChannels(db, ids, [scope.channelId]);
}

export async function getMessagesByIdsInChannels(db: Database, ids: string[], channelIds: string[]) {
  if (ids.length === 0 || channelIds.length === 0) return [];
  // `ids` are the reply-target ids of a message page (up to ~200), so this
  // `inArray` is unbounded — chunk for D1's 100-param limit; no order/limit → concat.
  const rows = (
    await Promise.all(
      chunk([...new Set(channelIds)], Math.floor(D1_MAX_IN_PARAMS / 2)).flatMap((channels) =>
      chunk([...new Set(ids)], D1_MAX_IN_PARAMS - channels.length).map((batch) =>
        db
          .select({
            ...messageProjection,
            seq: communityMessage.seq,
            clientNonce: communityMessage.clientNonce,
            friendshipId: communityMessage.friendshipId,
            discriminator: user.discriminator,
            authorEmail: user.email,
            authorIsBot: user.isBot,
          })
          .from(communityMessage)
          .innerJoin(user, eq(communityMessage.authorId, user.id))
          .where(and(inArray(communityMessage.id, batch), inArray(sql`+${communityMessage.channelId}`, channels)))
      ))
    )
  ).flat();
  return rows.map(parseEmbeds);
}

export async function getFirstMessageResourcesByChannelIds(db: Database, channelIds: string[]) {
  const uniqueIds = [...new Set(channelIds)];
  if (uniqueIds.length === 0) return [];
  const encodedChannelIds = JSON.stringify(uniqueIds);
  const targetChannelId = sql<string>`CAST(first_target.value AS TEXT)`;
  const first = db.select({
    channelId: targetChannelId.as("first_channel_id"),
    seq: sql<number | null>`(SELECT MIN(first_m.seq) FROM ${communityMessage} AS first_m WHERE first_m.channel_id = ${targetChannelId} AND first_m.deleted_at IS NULL)`.as("first_seq"),
  })
    .from(sql`json_each(${encodedChannelIds}) AS first_target`).as("first_messages");
  const rows = await db.select({
    ...messageProjection,
    seq: communityMessage.seq,
    clientNonce: communityMessage.clientNonce,
  })
    .from(first).innerJoin(communityMessage, and(eq(communityMessage.channelId, first.channelId), eq(communityMessage.seq, first.seq)))
    .innerJoin(user, eq(user.id, communityMessage.authorId));
  return rows.map(parseEmbeds);
}

export async function listReplierUserIdsByReplyTargets(
  db: Database,
  channelId: string,
  replyToIds: readonly string[],
): Promise<Map<string, string[]>>;
export async function listReplierUserIdsByReplyTargets(
  db: Database,
  targetsByChannel: ReadonlyMap<string, readonly string[]>,
): Promise<Map<string, string[]>>;
export async function listReplierUserIdsByReplyTargets(
  db: Database,
  channelIdOrTargets: string | ReadonlyMap<string, readonly string[]>,
  replyToIds?: readonly string[],
): Promise<Map<string, string[]>> {
  const targets: ReadonlyArray<[string, readonly string[]]> =
    typeof channelIdOrTargets === "string"
      ? [[channelIdOrTargets, replyToIds ?? []]]
      : [...channelIdOrTargets.entries()];
  const statements = targets.flatMap(([channelId, ids]) =>
    chunk([...new Set(ids.filter((id) => id.length > 0))], D1_MAX_IN_PARAMS - 1).map((batch) =>
      db
        .selectDistinct({
          replyToId: communityMessage.replyToId,
          authorId: communityMessage.authorId,
        })
        .from(communityMessage)
        .where(
          and(
            eq(communityMessage.channelId, channelId),
            inArray(communityMessage.replyToId, batch),
            isNotNull(communityMessage.replyToId),
            isNull(communityMessage.deletedAt),
          ),
        ),
    ),
  );
  const result = new Map<string, string[]>();
  if (statements.length === 0) return result;
  const rows: Array<{ replyToId: string | null; authorId: string }> = [];
  for (const part of chunk(statements, 50)) {
    const partRows = (
      (await runBatchDynamic(db, part)) as Array<
        Array<{ replyToId: string | null; authorId: string }>
      >
    ).flat();
    rows.push(...partRows);
  }
  for (const row of rows) {
    if (!row.replyToId) continue;
    const list = result.get(row.replyToId) ?? [];
    if (!list.includes(row.authorId)) list.push(row.authorId);
    result.set(row.replyToId, list);
  }
  return result;
}

const replyBotOwnerMember = alias(communityServerMember, "reply_msg_bot_owner");

export function buildMessagesWithAuthorProfilesByIdsInChannelsQuery(
  db: Database,
  uniqueIds: readonly string[],
  uniqueChannelIds: readonly string[],
  serverId?: string | null,
) {
  const base = db
    .select({
      ...listedMessageProjection,
      discriminator: user.discriminator,
      ...JOINED_PROFILE_EXTRA_COLUMNS,
      ...(serverId ? { ownerHideMyBots: replyBotOwnerMember.hideMyBots } : {}),
    })
    .from(communityMessage)
    .innerJoin(user, eq(communityMessage.authorId, user.id))
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id));
  const joined = serverId
    ? base.leftJoin(replyBotOwnerMember, and(eq(replyBotOwnerMember.serverId, serverId), eq(replyBotOwnerMember.userId, user.ownerUserId)))
    : base;
  return joined.where(and(
    inArray(communityMessage.id, jsonTextSet(db, uniqueIds)),
    inArray(sql`+${communityMessage.channelId}`, jsonTextSet(db, uniqueChannelIds)),
  ));
}

export type RawBatchedMessageWithProfileRow =
  Awaited<ReturnType<typeof buildMessagesWithAuthorProfilesByIdsInChannelsQuery>>[number] & {
    ownerHideMyBots?: boolean | null;
  };

export function stripReplyAuthorProfileFields<T extends Partial<RawBatchedMessageWithProfileRow>>(row: T) {
  const {
    isBot: _b,
    profileUserId: _u,
    aboutMe: _a,
    bannerColor: _c,
    statusEmoji: _e,
    statusText: _t,
    ownerHideMyBots: _h,
    ...base
  } = row;
  return base;
}

export function extractAuthorProfileRows(
  rows: readonly RawBatchedMessageWithProfileRow[],
  includeServerHideFlag: boolean,
): JoinedResourceProfileRow[] {
  return rows.map((row) => ({
    id: row.authorId,
    name: row.authorName,
    discriminator: row.discriminator,
    image: row.authorImage,
    avatarVersion: row.authorAvatarVersion,
    isBot: Boolean(row.isBot),
    ownerUserId: row.authorOwnerUserId,
    profileUserId: row.profileUserId,
    aboutMe: row.aboutMe,
    bannerColor: row.bannerColor,
    statusEmoji: row.statusEmoji,
    statusText: row.statusText,
    ...(includeServerHideFlag
      ? { ownerHideMyBots: row.ownerHideMyBots == null ? null : Boolean(row.ownerHideMyBots) }
      : {}),
  }));
}

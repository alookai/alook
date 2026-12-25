import {
  aliasedTable,
  and,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNull,
  lte,
  ne,
  notExists,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { BatchItem } from "drizzle-orm/batch";
import { DECISION_CARD_MESSAGE_TYPE } from "../decision-card";
import type { Database } from "../../db";
import { runAtomicBatch } from "../../db/batch";
import {
  accountChannelCursor,
  communityChannel,
  communityChannelMember,
  communityMention,
  UNREAD_MENTION_SQL,
  communityMessage,
  communityServerMember,
} from "../../db/community-schema";
import { jsonTextSet } from "../../db/queries/json-set";
import { markMessageMentionReadBuilder } from "../../db/queries/community/mention";
import {
  accountReadStateRevisionBuilder,
  advanceReadStateRevisionWhenBuilder,
} from "../../db/queries/community/read-state";
import type {
  KernelAdvanceCursorOptions,
  KernelAdvanceCursorResult,
  KernelAppendMessageCommand,
  KernelChannelCaps,
} from "./types";

const participatingWithNotifySql = (notifyIdCol: SQLWrapper) => sql<number>`
  CASE
    WHEN ${communityChannel.type} IN ('dm', 'group_dm', 'work_thread') THEN 1
    WHEN ${communityChannel.type} = 'thread' AND ${notifyIdCol} IS NOT NULL THEN 1
    ELSE 0
  END
`;

const userRevSql = (accountId: string) =>
  sql<number>`COALESCE((SELECT r.revision FROM community_read_state_revision r WHERE r.user_id = ${accountId}), 0)`;

const BOT_CREATION_CARD_TYPE = "bot_creation_request";
const SERVER_SETUP_CARD_TYPE = "server_setup_request";
const BOT_TRIGGER_CARD_TYPE = "bot_trigger_request";

const hasUnreadAfterSeqInChannelSql = (
  accountId: string,
  channelIdRef: SQLWrapper,
  channelTypeRef: SQLWrapper,
  watermarkSeqExpr: SQLWrapper,
) => sql<boolean>`EXISTS (
  SELECT 1
  FROM community_message k_rem
  LEFT JOIN community_message_attachment k_rem_att
    ON k_rem_att.message_id = k_rem.id
    AND k_rem_att.position = 0
  WHERE k_rem.channel_id = ${channelIdRef}
    AND k_rem.seq > ${watermarkSeqExpr}
    AND k_rem.deleted_at IS NULL
    AND COALESCE(k_rem.type, 'default') NOT IN ('system', 'thread_created')
    AND (
      k_rem.author_id != ${accountId}
      OR (
        ${channelTypeRef} = 'work_thread'
        AND (
          k_rem.author_role = 'work_agent'
          OR k_rem.type IN (${BOT_CREATION_CARD_TYPE}, ${SERVER_SETUP_CARD_TYPE}, ${BOT_TRIGGER_CARD_TYPE})
        )
      )
    )
    AND NOT (
      ${channelTypeRef} = 'work_thread'
      AND k_rem.author_role = 'work_agent'
      AND COALESCE(k_rem.type, 'default') NOT IN (${BOT_CREATION_CARD_TYPE}, ${SERVER_SETUP_CARD_TYPE}, ${BOT_TRIGGER_CARD_TYPE}, ${DECISION_CARD_MESSAGE_TYPE})
      AND k_rem_att.message_id IS NULL
      AND trim(COALESCE(k_rem.content, ''), ' ' || char(9, 10, 13)) IN ('NO_REPLY', '\`NO_REPLY\`')
    )
)`;

const cursorAdvanceSet = (hasUnread: SQL | number) => ({
  readSeq: sql`excluded.read_seq`,
  readMessageId: sql`excluded.read_message_id`,
  readAt: sql`excluded.read_at`,
  hasUnread,
  updatedRev: sql`excluded.updated_rev`,
});

const cursorRowProjection = (fields: {
  accountId: SQL<string>;
  channelId: SQLWrapper;
  participating: SQL<number>;
  floorSeq: SQL<number>;
  readSeq: SQLWrapper;
  readMessageId: SQLWrapper;
  readAt: SQLWrapper;
  hasUnread: SQL<number>;
  updatedRev: SQL<number>;
}) => ({
  accountId: fields.accountId.as("account_id"),
  channelId: sql<string>`${fields.channelId}`.as("channel_id"),
  participating: fields.participating.as("participating"),
  floorSeq: fields.floorSeq.as("floor_seq"),
  readSeq: sql<number>`${fields.readSeq}`.as("read_seq"),
  readMessageId: sql<string | null>`${fields.readMessageId}`.as("read_message_id"),
  readAt: sql<string | null>`${fields.readAt}`.as("read_at"),
  hasUnread: fields.hasUnread.as("has_unread"),
  updatedRev: fields.updatedRev.as("updated_rev"),
});

/**
 * Unified Human + Bot 1-wave atomic cursor advance (Verb 3).
 * Derives `participating` from `community_channel.type` in SQL, protects partial ack,
 * clears `community_mention.read = 1` for both humans & bots, and bumps human revision via read-state.ts.
 */
export async function advanceCursor(
  db: Database,
  accountId: string,
  channelId: string,
  targetSeq: number,
  opts: KernelAdvanceCursorOptions,
): Promise<KernelAdvanceCursorResult> {
  if (!Number.isInteger(targetSeq) || targetSeq < 1) {
    return {
      found: false,
      advanced: false,
      changed: false,
      revision: 0,
      readSeq: 0,
      readMessageId: null,
      readAt: null,
      hasUnread: false,
    };
  }

  const targetMsgWhere = and(
    eq(communityMessage.channelId, channelId),
    eq(communityMessage.seq, targetSeq),
    ...(opts.expectedMessageId !== undefined ? [eq(communityMessage.id, opts.expectedMessageId)] : []),
  );
  const targetMsgExists = exists(
    db.select({ one: sql<number>`1` }).from(communityMessage).where(targetMsgWhere),
  );
  const cursorWillAdvance = and(
    targetMsgExists,
    notExists(
      db
        .select({ one: sql<number>`1` })
        .from(accountChannelCursor)
        .where(
          and(
            eq(accountChannelCursor.accountId, accountId),
            eq(accountChannelCursor.channelId, channelId),
            gte(accountChannelCursor.readSeq, targetSeq),
          ),
        ),
    ),
  )!;
  const unreadMentionThroughTarget = and(
    targetMsgExists,
    exists(
      db
        .select({ one: sql<number>`1` })
        .from(communityMention)
        .where(
          and(
            eq(communityMention.userId, accountId),
            eq(communityMention.channelId, channelId),
            UNREAD_MENTION_SQL,
            lte(communityMention.messageSeq, targetSeq),
          ),
        ),
    ),
  )!;

  const cmNotify = alias(communityChannelMember, "k_adv_notify");
  const participatingExpr = participatingWithNotifySql(cmNotify.id);
  const selectedCursor = db
    .select(
      cursorRowProjection({
        accountId: sql<string>`${accountId}`,
        channelId: communityMessage.channelId,
        participating: participatingExpr,
        floorSeq: sql<number>`0`,
        readSeq: communityMessage.seq,
        readMessageId: communityMessage.id,
        readAt: communityMessage.createdAt,
        hasUnread: sql<number>`CASE
          WHEN ${participatingExpr} = 1
            AND ${communityChannel.lastVisibleSeq} > 0
            AND ${communityMessage.seq} < ${communityChannel.lastVisibleSeq}
            AND ${hasUnreadAfterSeqInChannelSql(
              accountId,
              communityChannel.id,
              communityChannel.type,
              communityMessage.seq,
            )}
          THEN 1
          ELSE 0
        END`,
        updatedRev: userRevSql(accountId),
      }),
    )
    .from(communityMessage)
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .leftJoin(
      cmNotify,
      and(
        eq(cmNotify.channelId, communityChannel.id),
        eq(cmNotify.userId, accountId),
        eq(cmNotify.relation, "notify"),
      ),
    )
    .where(targetMsgWhere)
    .limit(1);

  const statements: BatchItem<"sqlite">[] = [];
  let revBumpIndex = -1;
  if (opts.actorKind === "human") {
    revBumpIndex = statements.length;
    statements.push(
      advanceReadStateRevisionWhenBuilder(
        db,
        accountId,
        or(cursorWillAdvance, unreadMentionThroughTarget)!,
      ),
    );
  }

  const upsertIndex = statements.length;
  const conflictHasUnread = sql`
    CASE
      WHEN ${accountChannelCursor.participating} = 0 THEN 0
      WHEN excluded.has_unread = 0 THEN 0
      WHEN MAX(excluded.read_seq, ${accountChannelCursor.floorSeq}) >= COALESCE((
        SELECT c.last_visible_seq FROM community_channel c WHERE c.id = excluded.channel_id
      ), 0) THEN 0
      ELSE ${accountChannelCursor.hasUnread}
    END
  `;
  statements.push(
    db
      .insert(accountChannelCursor)
      .select(selectedCursor)
      .onConflictDoUpdate({
        target: [accountChannelCursor.accountId, accountChannelCursor.channelId],
        set: cursorAdvanceSet(conflictHasUnread),
        setWhere: sql`${accountChannelCursor.readSeq} < excluded.read_seq`,
      })
      .returning({ readSeq: accountChannelCursor.readSeq }),
  );

  const mentionsIndex = statements.length;
  statements.push(
    db
      .update(communityMention)
      .set({ read: 1 })
      .where(
        and(
          targetMsgExists,
          eq(communityMention.userId, accountId),
          eq(communityMention.channelId, channelId),
          UNREAD_MENTION_SQL,
          lte(communityMention.messageSeq, targetSeq),
        ),
      )
      .returning({ id: communityMention.id }),
    db.select({ id: communityMessage.id }).from(communityMessage).where(targetMsgWhere).limit(1),
    db
      .select({
        readSeq: accountChannelCursor.readSeq,
        readMessageId: accountChannelCursor.readMessageId,
        readAt: accountChannelCursor.readAt,
        hasUnread: accountChannelCursor.hasUnread,
      })
      .from(accountChannelCursor)
      .where(
        and(
          eq(accountChannelCursor.accountId, accountId),
          eq(accountChannelCursor.channelId, channelId),
        ),
      )
      .limit(1),
    accountReadStateRevisionBuilder(db, accountId),
  );

  const results = await runAtomicBatch(db, statements);
  const found = ((results[mentionsIndex + 1] as Array<{ id: string }>) ?? []).length > 0;
  const advanced = ((results[upsertIndex] as Array<{ readSeq: number }>) ?? []).length > 0;
  const clearedMentions = ((results[mentionsIndex] as Array<{ id: string }>) ?? []).length > 0;
  const revBumped =
    revBumpIndex >= 0 && ((results[revBumpIndex] as Array<{ revision: number }>) ?? []).length > 0;
  const finalCursor = (
    results[mentionsIndex + 2] as Array<{
      readSeq: number;
      readMessageId: string | null;
      readAt: string | null;
      hasUnread: number;
    }>
  )[0];
  const revision = (results[mentionsIndex + 3] as Array<{ revision: number }>)[0]?.revision ?? 0;

  return {
    found,
    advanced,
    changed: advanced || clearedMentions || revBumped,
    revision,
    readSeq: finalCursor?.readSeq ?? 0,
    readMessageId: finalCursor?.readMessageId ?? null,
    readAt: finalCursor?.readAt ?? null,
    hasUnread: Boolean(finalCursor?.hasUnread),
  };
}

/** Set-based kernel cursor bulk advance (single-sourced alongside advanceCursor). */
export function markManyKernelCursorsBuilder(
  db: Database,
  userId: string,
  messages: ReadonlyArray<{ id: string; channelId: string; createdAt: string; seq: number }>,
) {
  const encoded = JSON.stringify(
    messages.map((m) => [m.channelId, m.id, m.createdAt, m.seq]),
  );
  const targetChannelId = sql<string>`CAST(json_extract(k_mark_target.value, '$[0]') AS TEXT)`;
  const targetMessageId = sql<string>`CAST(json_extract(k_mark_target.value, '$[1]') AS TEXT)`;
  const targetCreatedAt = sql<string>`CAST(json_extract(k_mark_target.value, '$[2]') AS TEXT)`;
  const targetSeq = sql<number>`CAST(json_extract(k_mark_target.value, '$[3]') AS INTEGER)`;
  const cmNotify = alias(communityChannelMember, "k_mark_notify");
  const participatingExpr = participatingWithNotifySql(cmNotify.id);
  const selected = db
    .select(
      cursorRowProjection({
        accountId: sql<string>`${userId}`,
        channelId: communityChannel.id,
        participating: participatingExpr,
        floorSeq: sql<number>`0`,
        readSeq: targetSeq,
        readMessageId: targetMessageId,
        readAt: targetCreatedAt,
        hasUnread: sql<number>`
          CASE
            WHEN ${participatingExpr} = 1
              AND ${communityChannel.lastVisibleSeq} > 0
              AND ${targetSeq} < ${communityChannel.lastVisibleSeq}
              AND ${hasUnreadAfterSeqInChannelSql(userId, communityChannel.id, communityChannel.type, targetSeq)}
            THEN 1
            ELSE 0
          END
        `,
        updatedRev: userRevSql(userId),
      }),
    )
    .from(sql`json_each(${encoded}) AS k_mark_target`)
    .innerJoin(communityChannel, eq(communityChannel.id, targetChannelId))
    .leftJoin(
      cmNotify,
      and(
        eq(cmNotify.channelId, communityChannel.id),
        eq(cmNotify.userId, userId),
        eq(cmNotify.relation, "notify"),
      ),
    );

  return db
    .insert(accountChannelCursor)
    .select(selected)
    .onConflictDoUpdate({
      target: [accountChannelCursor.accountId, accountChannelCursor.channelId],
      set: cursorAdvanceSet(sql`
        CASE
          WHEN ${accountChannelCursor.participating} = 0 THEN 0
          WHEN MAX(excluded.read_seq, ${accountChannelCursor.floorSeq}) >= COALESCE((
            SELECT c.last_visible_seq FROM community_channel c WHERE c.id = excluded.channel_id
          ), 0) THEN 0
          WHEN NOT ${hasUnreadAfterSeqInChannelSql(
            userId,
            accountChannelCursor.channelId,
            sql`COALESCE((SELECT c.type FROM community_channel c WHERE c.id = excluded.channel_id), 'text')`,
            sql`MAX(excluded.read_seq, ${accountChannelCursor.floorSeq})`,
          )} THEN 0
          ELSE ${accountChannelCursor.hasUnread}
        END
      `),
      setWhere: sql`${accountChannelCursor.readSeq} < excluded.read_seq`,
    });
}

export type ParticipatingCursorFloorMode = "zero" | "head" | "head_minus_one";

/** Mark accounts as participating in a small-membership channel (zero SQLite triggers). */
export function upsertParticipatingCursorsBuilder(
  db: Database,
  channelId: string,
  userIds: readonly string[],
  opts?: {
    initialHasUnread?: boolean;
    floorSeq?: number;
    floorToCurrentHead?: boolean;
    floorMode?: ParticipatingCursorFloorMode;
    requireAccessRelation?: boolean;
  },
) {
  const encoded = JSON.stringify([...new Set(userIds.filter(Boolean))]);
  const floorMode = opts?.floorMode ?? (opts?.floorToCurrentHead ? "head" : "zero");
  const floorSeqExpr =
    floorMode === "head"
      ? sql<number>`COALESCE(${communityChannel.lastSeq}, 0)`
      : floorMode === "head_minus_one"
        ? sql<number>`MAX(COALESCE(${communityChannel.lastSeq}, 0) - 1, 0)`
        : sql<number>`${opts?.floorSeq ?? 0}`;
  const updateFloorOnRejoin = opts?.floorMode !== undefined || opts?.floorToCurrentHead === true;
  const uidExpr = sql<string>`CAST(k_part_uid.value AS TEXT)`;
  const baseSelect = db
    .select(
      cursorRowProjection({
        accountId: uidExpr,
        channelId: communityChannel.id,
        participating: sql<number>`1`,
        floorSeq: floorSeqExpr,
        readSeq: sql<number>`0`,
        readMessageId: sql<string | null>`NULL`,
        readAt: sql<string | null>`NULL`,
        hasUnread: opts?.initialHasUnread
          ? sql<number>`CASE WHEN ${communityChannel.lastVisibleSeq} > ${floorSeqExpr} THEN 1 ELSE 0 END`
          : sql<number>`0`,
        updatedRev: sql<number>`0`,
      }),
    )
    .from(sql`json_each(${encoded}) AS k_part_uid`)
    .innerJoin(communityChannel, eq(communityChannel.id, channelId));
  const selected = opts?.requireAccessRelation
    ? baseSelect
        .crossJoin(communityChannelMember)
        .where(
          and(
            eq(communityChannelMember.channelId, channelId),
            eq(communityChannelMember.userId, uidExpr),
            eq(communityChannelMember.relation, "access"),
          ),
        )
    : baseSelect;
  const effectiveFloorOnConflict = updateFloorOnRejoin
    ? sql`CASE
        WHEN ${accountChannelCursor.participating} = 0 THEN excluded.floor_seq
        ELSE ${accountChannelCursor.floorSeq}
      END`
    : accountChannelCursor.floorSeq;
  return db
    .insert(accountChannelCursor)
    .select(selected)
    .onConflictDoUpdate({
      target: [accountChannelCursor.accountId, accountChannelCursor.channelId],
      set: {
        participating: 1,
        ...(updateFloorOnRejoin ? { floorSeq: effectiveFloorOnConflict } : {}),
        hasUnread: opts?.initialHasUnread
          ? sql`
              CASE
                WHEN (
                  SELECT c.last_visible_seq FROM community_channel c
                  WHERE c.id = excluded.channel_id
                ) > MAX(${accountChannelCursor.readSeq}, ${effectiveFloorOnConflict}) THEN 1
                ELSE 0
              END
            `
          : accountChannelCursor.hasUnread,
      },
    });
}

/** Deactivate participating cursors when accounts leave a thread/group_dm/server channel. */
export function deactivateParticipatingCursorsBuilder(
  db: Database,
  channelIds: readonly string[] | SQLWrapper,
  userIds: readonly string[],
  extraConditions: readonly SQL<unknown>[] = [],
) {
  const uniqueUsers = [...new Set(userIds.filter(Boolean))];
  const channelCond = Array.isArray(channelIds)
    ? (() => {
        const uniqueChannels = [...new Set(channelIds.filter(Boolean))];
        return uniqueChannels.length === 1
          ? eq(accountChannelCursor.channelId, uniqueChannels[0]!)
          : inArray(accountChannelCursor.channelId, jsonTextSet(db, uniqueChannels));
      })()
    : inArray(accountChannelCursor.channelId, channelIds);
  return db
    .update(accountChannelCursor)
    .set({ participating: 0, hasUnread: 0 })
    .where(
      and(
        channelCond,
        uniqueUsers.length === 1
          ? eq(accountChannelCursor.accountId, uniqueUsers[0]!)
          : inArray(accountChannelCursor.accountId, jsonTextSet(db, uniqueUsers)),
        ...extraConditions,
      ),
    );
}

/** Advance author's read cursor + clear mentions atomically inside `appendMessage`. */
export function buildAuthorCursorStatements(
  db: Database,
  cmd: KernelAppendMessageCommand,
  ctx: { messageId: string; seqExpr: SQL<number>; now: string; caps: KernelChannelCaps },
): BatchItem<"sqlite">[] {
  const revExpr = userRevSql(cmd.authorId);
  const preserve = cmd.preserveReadStateWhenOtherUnread;
  if (!preserve || !cmd.replyToId) {
    return [
      db
        .insert(accountChannelCursor)
        .values({
          accountId: cmd.authorId,
          channelId: cmd.channelId,
          participating: ctx.caps.participating ? 1 : 0,
          floorSeq: 0,
          readSeq: ctx.seqExpr,
          readMessageId: ctx.messageId,
          readAt: ctx.now,
          hasUnread: 0,
          updatedRev: revExpr,
        })
        .onConflictDoUpdate({
          target: [accountChannelCursor.accountId, accountChannelCursor.channelId],
          set: {
            ...(ctx.caps.participating ? { participating: 1 } : {}),
            readSeq: ctx.seqExpr,
            readMessageId: ctx.messageId,
            readAt: ctx.now,
            hasUnread: 0,
            updatedRev: revExpr,
          },
          setWhere: sql`${accountChannelCursor.readSeq} < ${ctx.seqExpr}`,
        }),
      db
        .update(communityMention)
        .set({ read: 1 })
        .where(
          and(
            eq(communityMention.userId, cmd.authorId),
            eq(communityMention.channelId, cmd.channelId),
            UNREAD_MENTION_SQL,
            lte(communityMention.messageSeq, ctx.seqExpr),
          ),
        ),
    ];
  }

  const existingCursor = aliasedTable(accountChannelCursor, "k_preserve_cursor");
  const otherMsg = aliasedTable(communityMessage, "k_preserve_other");
  const answeredReply = aliasedTable(communityMessage, "k_preserve_reply");
  const effectiveWatermark = sql<number>`MAX(COALESCE(${existingCursor.readSeq}, 0), COALESCE(${existingCursor.floorSeq}, 0))`;
  const unreadGuard = preserve.serverId
    ? or(
        and(gt(existingCursor.readSeq, 0), gt(otherMsg.seq, effectiveWatermark)),
        and(
          or(isNull(existingCursor.accountId), eq(existingCursor.readSeq, 0)),
          gt(otherMsg.seq, sql<number>`COALESCE(${existingCursor.floorSeq}, 0)`),
          or(isNull(communityServerMember.id), gt(otherMsg.createdAt, communityServerMember.joinedAt)),
        ),
      )
    : gt(otherMsg.seq, effectiveWatermark);

  const noOtherUnread = notExists(
    db
      .select({ one: sql<number>`1` })
      .from(otherMsg)
      .leftJoin(
        answeredReply,
        and(
          eq(answeredReply.channelId, otherMsg.channelId),
          eq(answeredReply.replyToId, otherMsg.id),
          eq(answeredReply.authorId, cmd.authorId),
        ),
      )
      .where(
        and(
          eq(otherMsg.channelId, communityMessage.channelId),
          isNull(otherMsg.deletedAt),
          sql`COALESCE(${otherMsg.type}, 'default') NOT IN ('system', 'thread_created')`,
          ne(otherMsg.authorId, cmd.authorId),
          ne(otherMsg.id, communityMessage.id),
          ne(otherMsg.id, cmd.replyToId),
          unreadGuard,
          or(ne(otherMsg.type, DECISION_CARD_MESSAGE_TYPE), isNull(answeredReply.id)),
        ),
      ),
  );

  const baseSelect = db
    .select(
      cursorRowProjection({
        accountId: sql<string>`${cmd.authorId}`,
        channelId: communityMessage.channelId,
        participating: sql<number>`${ctx.caps.participating ? 1 : 0}`,
        floorSeq: sql<number>`0`,
        readSeq: communityMessage.seq,
        readMessageId: communityMessage.id,
        readAt: communityMessage.createdAt,
        hasUnread: sql<number>`0`,
        updatedRev: revExpr,
      }),
    )
    .from(communityMessage)
    .leftJoin(
      existingCursor,
      and(eq(existingCursor.accountId, cmd.authorId), eq(existingCursor.channelId, cmd.channelId)),
    );
  const joined = preserve.serverId
    ? baseSelect.leftJoin(
        communityServerMember,
        and(
          eq(communityServerMember.serverId, preserve.serverId),
          eq(communityServerMember.userId, cmd.authorId),
        ),
      )
    : baseSelect;
  const selected = joined.where(and(eq(communityMessage.id, ctx.messageId), noOtherUnread)).limit(1);

  return [
    db
      .insert(accountChannelCursor)
      .select(selected)
      .onConflictDoUpdate({
        target: [accountChannelCursor.accountId, accountChannelCursor.channelId],
        set: { ...(ctx.caps.participating ? { participating: 1 } : {}), ...cursorAdvanceSet(0) },
        setWhere: sql`${accountChannelCursor.readSeq} < excluded.read_seq`,
      }),
    ...(cmd.markReplyMentionRead ? [markMessageMentionReadBuilder(db, cmd.authorId, cmd.replyToId)] : []),
  ];
}

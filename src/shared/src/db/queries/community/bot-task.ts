import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { nanoid } from "nanoid";
import {
  communityBotTaskEvent,
  communityChannel,
  communityMessage,
  communityMessageAttachment,
  communityMessageMark,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatch } from "../../batch";
import { jsonTextSet } from "../json-set";
import { serializeBlockedByIds } from "./mark";

export const BOT_TASK_EVENT_KINDS = ["marked", "progress", "blocked", "resumed", "done"] as const;
export type BotTaskEventKind = (typeof BOT_TASK_EVENT_KINDS)[number];
export const BOT_TASK_MAX_EVENTS_PER_BOT_MESSAGE = 50;
export const BOT_TASK_PRUNE_INTERVAL = 10;
export const BOT_TASK_REPLY_CHAIN_MAX_DEPTH = 50;
export const BOT_TASK_REPLY_CHAIN_LIMIT = 500;
export const BOT_TASK_DETAIL_DEFAULT_LIMIT = 30;
export const BOT_TASK_DETAIL_MAX_LIMIT = 100;

export type BotTaskDetailCursor = {
  createdAt: string;
  id: string;
};

function clampDetailLimit(limit?: number): number {
  return Math.max(1, Math.min(limit ?? BOT_TASK_DETAIL_DEFAULT_LIMIT, BOT_TASK_DETAIL_MAX_LIMIT));
}

function sliceNewestPage<T>(raw: readonly T[], pageLimit: number) {
  const hasMore = raw.length > pageLimit;
  const rows = (hasMore ? raw.slice(0, pageLimit) : raw).slice().reverse();
  return { rows, hasMore };
}

function buildPruneBotTaskEventsStatement(db: Database, botId: string, messageId: string) {
  return db.delete(communityBotTaskEvent).where(and(
    eq(communityBotTaskEvent.botId, botId),
    eq(communityBotTaskEvent.messageId, messageId),
    sql`${communityBotTaskEvent.id} NOT IN (SELECT id FROM community_bot_task_event WHERE bot_id = ${botId} AND message_id = ${messageId} ORDER BY created_at DESC, id DESC LIMIT ${BOT_TASK_MAX_EVENTS_PER_BOT_MESSAGE})`,
  ));
}

export async function appendBotTaskEvent(
  db: Database,
  input: {
    ownerUserId: string;
    botId: string;
    channelId: string;
    messageId: string;
    kind: BotTaskEventKind;
    note?: string | null;
    blockedBy?: readonly string[] | null;
    createdAt?: string;
  },
) {
  const createdAt = input.createdAt ?? new Date().toISOString();
  const id = nanoid();
  const insertStmt = db.insert(communityBotTaskEvent).values({
    id,
    ownerUserId: input.ownerUserId,
    botId: input.botId,
    channelId: input.channelId,
    messageId: input.messageId,
    kind: input.kind,
    note: input.note ?? null,
    blockedBy: serializeBlockedByIds(input.blockedBy),
    createdAt,
  });
  // Stateless probabilistic 1-in-10 prune (plus guaranteed prune on terminal 'done')
  // packed into a single atomic db.batch() -> 1 D1 wave, zero RAM state.
  if (input.kind === "done" || id.charCodeAt(0) % BOT_TASK_PRUNE_INTERVAL === 0) {
    await runBatch(db, [insertStmt, buildPruneBotTaskEventsStatement(db, input.botId, input.messageId)]);
  } else {
    await insertStmt;
  }
  return { id, createdAt };
}

export function buildSoftDeleteBotTaskStatements(db: Database, ownerScopedIds: SQLWrapper) {
  return [
    db.delete(communityMessageMark).where(inArray(communityMessageMark.userId, ownerScopedIds)),
    db.delete(communityBotTaskEvent).where(inArray(communityBotTaskEvent.botId, ownerScopedIds)),
  ];
}

export function buildDeleteBotTaskEventsForUsersInServerChannels(
  db: Database,
  serverChannelIds: SQLWrapper,
  removedUserIds: readonly string[],
) {
  return db.delete(communityBotTaskEvent).where(and(
    inArray(communityBotTaskEvent.channelId, serverChannelIds),
    inArray(communityBotTaskEvent.botId, jsonTextSet(db, removedUserIds)),
  ));
}

export function buildDeleteBotTaskEventsForUsersInChannelTree(
  db: Database,
  channelId: string,
  childIds: SQLWrapper,
  userId: string,
  removedUserIds: readonly string[],
  cascadeGuards: readonly SQL[],
) {
  return db.delete(communityBotTaskEvent).where(and(
    removedUserIds.length > 1
      ? inArray(communityBotTaskEvent.botId, jsonTextSet(db, removedUserIds))
      : eq(communityBotTaskEvent.botId, userId),
    or(eq(communityBotTaskEvent.channelId, channelId), inArray(communityBotTaskEvent.channelId, childIds)),
    ...cascadeGuards,
  ));
}

export async function hasOwnerBotTasks(
  db: Database,
  ownerUserId: string,
  botIds: readonly string[],
  doneSinceIso: string,
): Promise<boolean> {
  const uniqueBotIds = [...new Set(botIds)];
  if (uniqueBotIds.length === 0) return false;
  const [activeHit, doneHit] = await runBatch(db, [
    db
      .select({ ok: sql<number>`1`.as("ok") })
      .from(sql`json_each(${JSON.stringify(uniqueBotIds)}) AS owned_bot`)
      .crossJoin(communityMessageMark)
      .where(eq(communityMessageMark.userId, sql<string>`CAST(owned_bot.value AS TEXT)`))
      .limit(1),
    db
      .select({ ok: sql<number>`1`.as("ok") })
      .from(communityBotTaskEvent)
      .where(and(
        eq(communityBotTaskEvent.ownerUserId, ownerUserId),
        eq(communityBotTaskEvent.kind, "done"),
        gte(communityBotTaskEvent.createdAt, doneSinceIso),
      ))
      .limit(1),
  ]);
  return activeHit.length > 0 || doneHit.length > 0;
}

const taskTargetCols = {
  messageContent: communityMessage.content,
  messageSeq: communityMessage.seq,
  messageCreatedAt: sql<string>`${communityMessage.createdAt}`.as("message_created_at"),
  channelName: communityChannel.name,
  channelType: communityChannel.type,
  serverId: communityChannel.serverId,
  parentChannelId: communityChannel.parentChannelId,
};

const botProfileCols = {
  botName: user.name,
  botImage: user.image,
  botAvatarVersion: user.avatarVersion,
  botIsBot: user.isBot,
  botOwnerUserId: user.ownerUserId,
  botDeletedAt: user.deletedAt,
};

const eventCols = {
  id: communityBotTaskEvent.id,
  botId: communityBotTaskEvent.botId,
  kind: communityBotTaskEvent.kind,
  note: communityBotTaskEvent.note,
  blockedBy: communityBotTaskEvent.blockedBy,
  createdAt: communityBotTaskEvent.createdAt,
  ...botProfileCols,
};

const replyCols = {
  id: communityMessage.id,
  channelId: communityMessage.channelId,
  authorId: communityMessage.authorId,
  content: communityMessage.content,
  type: communityMessage.type,
  seq: communityMessage.seq,
  replyToId: communityMessage.replyToId,
  clientNonce: communityMessage.clientNonce,
  embeds: communityMessage.embeds,
  deletedAt: communityMessage.deletedAt,
  createdAt: communityMessage.createdAt,
  hasAttachments: sql<string | null>`${communityMessageAttachment.messageId}`.as("has_attachments"),
  authorName: sql<string>`${user.name}`.as("author_name"),
  authorImage: sql<string | null>`${user.image}`.as("author_image"),
  authorAvatarVersion: sql<number | null>`${user.avatarVersion}`.as("author_avatar_version"),
};

type TaskReplyRow = {
  id: string;
  channelId: string;
  authorId: string;
  content: string;
  type: string;
  seq: number;
  replyToId: string | null;
  clientNonce: string | null;
  embeds: string | null;
  createdAt: string;
  hasAttachments: boolean;
  authorName: string;
  authorImage: string | null;
  authorAvatarVersion: number | null;
};

type RawTaskReplyRow = Omit<TaskReplyRow, "hasAttachments"> & {
  deletedAt: string | null;
  hasAttachments: string | null;
};

function toReplyRow({ deletedAt: _deletedAt, hasAttachments, ...row }: RawTaskReplyRow): TaskReplyRow {
  return {
    ...row,
    hasAttachments: Boolean(hasAttachments),
  };
}

function beforeCursorCond(
  createdAtCol: SQLWrapper,
  idCol: SQLWrapper,
  before: BotTaskDetailCursor | undefined,
): SQL | undefined {
  if (!before) return undefined;
  return and(
    lte(createdAtCol, before.createdAt),
    or(
      lt(createdAtCol, before.createdAt),
      and(eq(createdAtCol, before.createdAt), lt(idCol, before.id)),
    ),
  );
}

export async function listBotTaskEventsPage(
  db: Database,
  opts: {
    messageId: string;
    before?: BotTaskDetailCursor;
    limit?: number;
    excludeBotIds?: readonly string[];
  },
) {
  const pageLimit = clampDetailLimit(opts.limit);
  const conds: SQL[] = [eq(communityBotTaskEvent.messageId, opts.messageId)];
  const cursorCond = beforeCursorCond(communityBotTaskEvent.createdAt, communityBotTaskEvent.id, opts.before);
  if (cursorCond) conds.push(cursorCond);

  const excluded = [...new Set(opts.excludeBotIds ?? [])];
  if (excluded.length > 0) {
    conds.push(
      sql`${communityBotTaskEvent.botId} NOT IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(excluded)}))`,
    );
  }

  const raw = await db
    .select(eventCols)
    .from(communityBotTaskEvent)
    .innerJoin(user, eq(communityBotTaskEvent.botId, user.id))
    .where(and(...conds))
    .orderBy(desc(communityBotTaskEvent.createdAt), desc(communityBotTaskEvent.id))
    .limit(pageLimit + 1);
  const { rows: events, hasMore: hasMoreEvents } = sliceNewestPage(raw, pageLimit);
  return { events, hasMoreEvents };
}

export async function listOwnerBotTaskData(
  db: Database,
  opts: {
    ownerUserId: string;
    botIds: readonly string[];
    visibleAnchorChannelIds: readonly string[];
    doneSinceIso: string;
    maxActivePerBot?: number;
    maxDone?: number;
  },
) {
  const uniqueBotIds = [...new Set(opts.botIds)];
  const uniqueAnchorIds = [...new Set(opts.visibleAnchorChannelIds)];
  if (uniqueBotIds.length === 0 || uniqueAnchorIds.length === 0) {
    return {
      activeMarks: [],
      activePeerMarks: [],
      recentDoneEvents: [],
      activeDoneParticipants: [],
    };
  }
  const maxActivePerBot = opts.maxActivePerBot ?? 100;
  const maxDone = opts.maxDone ?? 60;
  const anchorCond = inArray(
    sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`,
    jsonTextSet(db, uniqueAnchorIds),
  );

  const perBotQueries = uniqueBotIds.map((botId) =>
    db
      .select({
        botId: communityMessageMark.userId,
        channelId: communityMessageMark.channelId,
        messageId: communityMessageMark.messageId,
        note: communityMessageMark.note,
        blocked: communityMessageMark.blocked,
        blockedBy: communityMessageMark.blockedBy,
        createdAt: communityMessageMark.createdAt,
        updatedAt: communityMessageMark.updatedAt,
        ...taskTargetCols,
      })
      .from(communityMessageMark)
      .innerJoin(communityMessage, eq(communityMessageMark.messageId, communityMessage.id))
      .innerJoin(communityChannel, eq(communityChannel.id, communityMessageMark.channelId))
      .where(and(
        eq(communityMessageMark.userId, botId),
        isNull(communityMessage.deletedAt),
        anchorCond,
      ))
      .orderBy(desc(communityMessageMark.createdAt))
      .limit(maxActivePerBot),
  );

  const recentDoneQuery = db
    .select({
      botId: communityBotTaskEvent.botId,
      channelId: communityBotTaskEvent.channelId,
      messageId: communityBotTaskEvent.messageId,
      note: communityBotTaskEvent.note,
      createdAt: communityBotTaskEvent.createdAt,
      ...taskTargetCols,
    })
    .from(communityBotTaskEvent)
    .innerJoin(communityMessage, eq(communityBotTaskEvent.messageId, communityMessage.id))
    .innerJoin(communityChannel, eq(communityChannel.id, communityBotTaskEvent.channelId))
    .where(and(
      eq(communityBotTaskEvent.ownerUserId, opts.ownerUserId),
      eq(communityBotTaskEvent.kind, "done"),
      gte(communityBotTaskEvent.createdAt, opts.doneSinceIso),
      isNull(communityMessage.deletedAt),
      anchorCond,
    ))
    .orderBy(desc(communityBotTaskEvent.createdAt))
    .limit(maxDone);

  const [recentDoneEvents, ...perBotResults] = await runBatch(db, [recentDoneQuery, ...perBotQueries]);
  const activeMarks = (perBotResults as Array<Awaited<(typeof perBotQueries)[number]>>).flat();
  const taskMessageIds = [
    ...new Set([
      ...activeMarks.map((m) => m.messageId),
      ...(recentDoneEvents as Array<{ messageId: string }>).map((e) => e.messageId),
    ]),
  ];

  const [activePeerMarks, activeDoneParticipants] = taskMessageIds.length > 0
    ? await runBatch(db, [
        db
          .select({
            botId: communityMessageMark.userId,
            messageId: communityMessageMark.messageId,
            note: communityMessageMark.note,
            blocked: communityMessageMark.blocked,
            blockedBy: communityMessageMark.blockedBy,
            createdAt: communityMessageMark.createdAt,
            updatedAt: communityMessageMark.updatedAt,
          })
          .from(sql`json_each(${JSON.stringify(taskMessageIds)}) AS active_msg`)
          .crossJoin(communityMessageMark)
          .innerJoin(user, eq(communityMessageMark.userId, user.id))
          .where(and(
            eq(communityMessageMark.messageId, sql<string>`CAST(active_msg.value AS TEXT)`),
            eq(user.isBot, true),
          )),
        db
          .select({
            botId: communityBotTaskEvent.botId,
            messageId: communityBotTaskEvent.messageId,
            note: communityBotTaskEvent.note,
            createdAt: communityBotTaskEvent.createdAt,
          })
          .from(sql`json_each(${JSON.stringify(taskMessageIds)}) AS active_msg`)
          .crossJoin(communityBotTaskEvent)
          .where(and(
            eq(communityBotTaskEvent.messageId, sql<string>`CAST(active_msg.value AS TEXT)`),
            eq(communityBotTaskEvent.kind, "done"),
          )),
      ])
    : [[], []];

  return { activeMarks, activePeerMarks, recentDoneEvents, activeDoneParticipants };
}

export async function getOwnerBotTaskDetailData(
  db: Database,
  opts: {
    ownerUserId?: string;
    botIds: readonly string[];
    messageId: string;
    channelId: string;
    before?: BotTaskDetailCursor;
    limit?: number;
  },
) {
  const uniqueBotIds = [...new Set(opts.botIds)];
  if (uniqueBotIds.length === 0) {
    return {
      activeMarks: [],
      doneEvents: [],
      ownerDoneHit: false,
      eventBotIds: [] as string[],
      events: [],
      hasMoreEvents: false,
      directReplies: [],
      threadReplies: [],
      hasMoreThreadReplies: false,
      threadChannelId: null as string | null,
      threadArchived: false,
      sourceHasAttachments: false,
    };
  }

  const pageLimit = clampDetailLimit(opts.limit);
  const eventBeforeCond = beforeCursorCond(communityBotTaskEvent.createdAt, communityBotTaskEvent.id, opts.before);
  const messageBeforeCond = beforeCursorCond(communityMessage.createdAt, communityMessage.id, opts.before);
  const ownedBotIdsJson = JSON.stringify(uniqueBotIds);
  const ownedBotIdFilter = sql`${communityBotTaskEvent.botId} IN (
    SELECT CAST(value AS TEXT) FROM json_each(${ownedBotIdsJson})
  )`;

  // Single-wave D1 batch: marks, done history, active-owned done probe, all event bot IDs,
  // paged events, bounded recursive reply chain (with INSTR cycle guard), child thread + paged replies,
  // and source attachment probe.
  const [
    activeMarks,
    doneEvents,
    ownerDoneRows,
    eventBotRows,
    rawEvents,
    rawChainReplies,
    childThreads,
    rawThreadReplies,
    sourceAttachmentRows,
  ] = await runBatch(db, [
    db
      .select({
        botId: communityMessageMark.userId,
        note: communityMessageMark.note,
        blocked: communityMessageMark.blocked,
        blockedBy: communityMessageMark.blockedBy,
        createdAt: communityMessageMark.createdAt,
        updatedAt: communityMessageMark.updatedAt,
        ...botProfileCols,
      })
      .from(communityMessageMark)
      .innerJoin(user, eq(communityMessageMark.userId, user.id))
      .where(and(eq(communityMessageMark.messageId, opts.messageId), eq(user.isBot, true))),
    db
      .select({
        id: communityBotTaskEvent.id,
        botId: communityBotTaskEvent.botId,
        note: communityBotTaskEvent.note,
        createdAt: communityBotTaskEvent.createdAt,
        ...botProfileCols,
      })
      .from(communityBotTaskEvent)
      .innerJoin(user, eq(communityBotTaskEvent.botId, user.id))
      .where(and(eq(communityBotTaskEvent.messageId, opts.messageId), eq(communityBotTaskEvent.kind, "done")))
      .orderBy(desc(communityBotTaskEvent.createdAt), desc(communityBotTaskEvent.id))
      .limit(50),
    db
      .select({
        id: communityBotTaskEvent.id,
        botId: communityBotTaskEvent.botId,
        note: communityBotTaskEvent.note,
        createdAt: communityBotTaskEvent.createdAt,
      })
      .from(communityBotTaskEvent)
      .where(and(
        eq(communityBotTaskEvent.messageId, opts.messageId),
        eq(communityBotTaskEvent.kind, "done"),
        ownedBotIdFilter,
        ...(opts.ownerUserId ? [eq(communityBotTaskEvent.ownerUserId, opts.ownerUserId)] : []),
      ))
      .orderBy(desc(communityBotTaskEvent.createdAt), desc(communityBotTaskEvent.id))
      .limit(1),
    // Seeks idx_bot_task_event_message_created without DISTINCT/TEMP B-TREE; deduped in JS for single-pass Hide-My-Bots
    db
      .select({ botId: communityBotTaskEvent.botId })
      .from(communityBotTaskEvent)
      .where(eq(communityBotTaskEvent.messageId, opts.messageId)),
    db
      .select(eventCols)
      .from(communityBotTaskEvent)
      .innerJoin(user, eq(communityBotTaskEvent.botId, user.id))
      .where(
        eventBeforeCond
          ? and(eq(communityBotTaskEvent.messageId, opts.messageId), eventBeforeCond)
          : eq(communityBotTaskEvent.messageId, opts.messageId),
      )
      .orderBy(desc(communityBotTaskEvent.createdAt), desc(communityBotTaskEvent.id))
      .limit(pageLimit + 1),
    // Single-RTT bounded recursive CTE seeking idx_message_channel_reply_seq (0 SCAN, 0 TEMP B-TREE) with INSTR cycle guard.
    // Note: bounded to BOT_TASK_REPLY_CHAIN_LIMIT (500) direct reply-chain rows.
    db
      .select(replyCols)
      .from(sql`(
        WITH RECURSIVE reply_chain(id, depth, path) AS (
          SELECT cm.id, 1, '|' || ${opts.messageId} || '|' || cm.id || '|'
          FROM community_message cm
          WHERE cm.channel_id = ${opts.channelId}
            AND cm.reply_to_id IS NOT NULL
            AND cm.reply_to_id = ${opts.messageId}
          UNION ALL
          SELECT cm.id, rc.depth + 1, rc.path || cm.id || '|'
          FROM reply_chain rc
          CROSS JOIN community_message cm
            ON cm.channel_id = ${opts.channelId}
           AND cm.reply_to_id IS NOT NULL
           AND cm.reply_to_id = rc.id
          WHERE rc.depth < ${BOT_TASK_REPLY_CHAIN_MAX_DEPTH}
            AND INSTR(rc.path, '|' || cm.id || '|') = 0
          LIMIT ${BOT_TASK_REPLY_CHAIN_LIMIT}
        )
        SELECT id FROM reply_chain
      ) AS rc`)
      .crossJoin(communityMessage)
      .innerJoin(user, eq(communityMessage.authorId, user.id))
      .leftJoin(
        communityMessageAttachment,
        and(eq(communityMessageAttachment.messageId, communityMessage.id), eq(communityMessageAttachment.position, 0)),
      )
      .where(
        messageBeforeCond
          ? and(eq(communityMessage.id, sql<string>`rc.id`), isNull(communityMessage.deletedAt), messageBeforeCond)
          : and(eq(communityMessage.id, sql<string>`rc.id`), isNull(communityMessage.deletedAt)),
      ),
    db
      .select({ id: communityChannel.id, archived: communityChannel.archived })
      .from(communityChannel)
      .where(and(
        eq(communityChannel.parentChannelId, opts.channelId),
        isNotNull(communityChannel.parentMessageId),
        eq(communityChannel.parentMessageId, opts.messageId),
        eq(communityChannel.type, "thread"),
      ))
      .limit(1),
    db
      .select(replyCols)
      .from(communityMessage)
      .innerJoin(user, eq(communityMessage.authorId, user.id))
      .leftJoin(
        communityMessageAttachment,
        and(eq(communityMessageAttachment.messageId, communityMessage.id), eq(communityMessageAttachment.position, 0)),
      )
      .where(and(
        eq(
          communityMessage.channelId,
          sql`(SELECT id FROM community_channel WHERE parent_channel_id = ${opts.channelId} AND parent_message_id IS NOT NULL AND parent_message_id = ${opts.messageId} AND type = 'thread' LIMIT 1)`,
        ),
        isNull(communityMessage.deletedAt),
        ...(messageBeforeCond ? [messageBeforeCond] : []),
      ))
      .orderBy(desc(communityMessage.createdAt), desc(communityMessage.id))
      .limit(pageLimit + 1),
    db
      .select({ ok: sql<number>`1`.as("ok") })
      .from(communityMessageAttachment)
      .where(eq(communityMessageAttachment.messageId, opts.messageId))
      .limit(1),
  ]);

  const { rows: events, hasMore: hasMoreEvents } = sliceNewestPage(rawEvents, pageLimit);
  const seenReplyIds = new Set<string>([opts.messageId]);
  const directReplies: TaskReplyRow[] = [];
  for (const row of rawChainReplies) {
    if (seenReplyIds.has(row.id)) continue;
    seenReplyIds.add(row.id);
    directReplies.push(toReplyRow(row));
  }

  const thread = childThreads[0] ?? null;
  const threadPage = thread ? sliceNewestPage(rawThreadReplies, pageLimit) : { rows: [], hasMore: false };
  const mergedDoneEvents =
    ownerDoneRows.length > 0 && !doneEvents.some((e) => e.id === ownerDoneRows[0]!.id)
      ? [...doneEvents, ownerDoneRows[0]!]
      : doneEvents;

  return {
    activeMarks,
    doneEvents: mergedDoneEvents,
    ownerDoneHit: ownerDoneRows.length > 0,
    eventBotIds: [...new Set(eventBotRows.map((r) => r.botId))],
    events,
    hasMoreEvents,
    directReplies,
    threadReplies: threadPage.rows.map(toReplyRow),
    hasMoreThreadReplies: threadPage.hasMore,
    threadChannelId: thread?.id ?? null,
    threadArchived: Boolean(thread?.archived),
    sourceHasAttachments: sourceAttachmentRows.length > 0,
  };
}

import {
  and,
  asc,
  desc,
  eq,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityAttachment,
  communityBotTaskEvent,
  communityChannel,
  communityMessage,
  communityMessageAttachment,
  communityMessageMark,
  DONE_BOT_TASK_EVENT_SQL,
} from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { createBatchPlan, runBatch } from "../../batch";
import { buildChannelIdAuthQuery } from "../../../community/kernel/authorize";
import { applyFlatChannelReadableFilter, createAuthorVisibleBotPlan } from "./channel-readable-sql";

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

function buildOwnedBotEventIdSql(ownedBotIdsJson: string): SQL {
  return sql`+${communityBotTaskEvent.botId} IN (SELECT CAST(value AS TEXT) FROM json_each(${ownedBotIdsJson}))`;
}

const messageAuthorCoreCols = {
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
  authorName: sql<string>`${user.name}`.as("author_name"),
  authorImage: sql<string | null>`${user.image}`.as("author_image"),
  authorAvatarVersion: sql<number | null>`${user.avatarVersion}`.as("author_avatar_version"),
};

const replyCols = {
  ...messageAuthorCoreCols,
  hasAttachments: sql<string | null>`${communityMessageAttachment.messageId}`.as("has_attachments"),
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
  return { ...row, hasAttachments: Boolean(hasAttachments) };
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

function buildTaskDetailPreflightQueries(db: Database, ownerUserId: string, messageId: string) {
  const preflightAuthorVis = createAuthorVisibleBotPlan("dbt_pre_avb", ownerUserId, { author: user });
  const ownedBotsQuery = db
    .select({
      id: user.id,
      name: user.name,
      image: user.image,
      avatarVersion: user.avatarVersion,
    })
    .from(user)
    .innerJoin(communityBotBinding, eq(communityBotBinding.userId, user.id))
    .where(and(eq(user.isBot, true), eq(user.ownerUserId, ownerUserId), isNull(user.deletedAt)));
  const sourceMessageQuery = preflightAuthorVis
    .apply(
      db
        .select({
          ...messageAuthorCoreCols,
          authorIsVisibleBot: preflightAuthorVis.isVisibleBotSelect.as("author_is_visible_bot"),
        })
        .from(communityMessage)
        .innerJoin(user, eq(communityMessage.authorId, user.id))
        .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId)),
    )
    .where(eq(communityMessage.id, messageId))
    .limit(1);
  const authQuery = buildChannelIdAuthQuery(
    db,
    ownerUserId,
    true,
    eq(
      communityChannel.id,
      sql`(SELECT channel_id FROM community_message WHERE id = ${messageId} LIMIT 1)`,
    ),
  );
  return { ownedBotsQuery, sourceMessageQuery, authQuery };
}

function buildTaskDetailChainRepliesQuery(
  db: Database,
  messageId: string,
  channelIdSql: SQL,
  messageBeforeCond: SQL | undefined,
) {
  // Single-RTT bounded recursive CTE seeking idx_message_channel_reply_seq (0 SCAN, 0 TEMP B-TREE)
  // with INSTR cycle guard, bounded to BOT_TASK_REPLY_CHAIN_LIMIT (500) direct reply-chain rows.
  return db
    .select(replyCols)
    .from(sql`(
      WITH RECURSIVE reply_chain(id, depth, path) AS (
        SELECT cm.id, 1, '|' || ${messageId} || '|' || cm.id || '|'
        FROM community_message cm
        WHERE cm.channel_id = ${channelIdSql}
          AND cm.reply_to_id IS NOT NULL
          AND cm.reply_to_id = ${messageId}
        UNION ALL
        SELECT cm.id, rc.depth + 1, rc.path || cm.id || '|'
        FROM reply_chain rc
        CROSS JOIN community_message cm
          ON cm.channel_id = ${channelIdSql}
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
    );
}

function buildTaskDetailThreadQueries(
  db: Database,
  messageId: string,
  channelIdSql: SQL,
  messageBeforeCond: SQL | undefined,
  pageLimit: number,
) {
  const childThreadsQuery = db
    .select({ id: communityChannel.id, archived: communityChannel.archived })
    .from(communityChannel)
    .where(and(
      eq(communityChannel.parentChannelId, channelIdSql),
      isNotNull(communityChannel.parentMessageId),
      eq(communityChannel.parentMessageId, messageId),
      eq(communityChannel.type, "thread"),
    ))
    .limit(1);
  const rawThreadRepliesQuery = db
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
        sql`(SELECT id FROM community_channel WHERE parent_channel_id = ${channelIdSql} AND parent_message_id IS NOT NULL AND parent_message_id = ${messageId} AND type = 'thread' LIMIT 1)`,
      ),
      isNull(communityMessage.deletedAt),
      ...(messageBeforeCond ? [messageBeforeCond] : []),
    ))
    .orderBy(desc(communityMessage.createdAt), desc(communityMessage.id))
    .limit(pageLimit + 1);
  return { childThreadsQuery, rawThreadRepliesQuery };
}

function buildTaskDetailSourceAttachmentsQuery(db: Database, messageId: string) {
  return db
    .select({
      id: communityAttachment.id,
      messageId: communityMessageAttachment.messageId,
      filename: communityAttachment.filename,
      r2Key: communityAttachment.r2Key,
      thumbnailR2Key: communityAttachment.thumbnailR2Key,
      contentType: communityAttachment.contentType,
      size: communityAttachment.size,
      width: communityAttachment.width,
      height: communityAttachment.height,
      displayMode: communityAttachment.displayMode,
    })
    .from(communityMessageAttachment)
    .crossJoin(communityAttachment)
    .where(and(
      eq(communityMessageAttachment.messageId, messageId),
      eq(communityAttachment.id, communityMessageAttachment.attachmentId),
    ))
    .orderBy(asc(communityMessageAttachment.position));
}

function finalizeTaskDetailCollections(opts: {
  messageId: string;
  channelId: string;
  pageLimit: number;
  rawEvents: readonly {
    id: string;
    botId: string;
    kind: string;
    note: string | null;
    blockedBy: string | null;
    createdAt: string;
  }[];
  rawChainReplies: readonly RawTaskReplyRow[];
  childThreads: readonly { id: string; archived: number | boolean | null }[];
  rawThreadReplies: readonly RawTaskReplyRow[];
  sourceAttachmentRows: readonly {
    id: string;
    messageId: string;
    filename: string;
    r2Key: string;
    thumbnailR2Key: string | null;
    contentType: string | null;
    size: number | null;
    width: number | null;
    height: number | null;
    displayMode: string | null;
  }[];
}) {
  const { rows: events, hasMore: hasMoreEvents } = sliceNewestPage(opts.rawEvents, opts.pageLimit);
  const seenReplyIds = new Set<string>([opts.messageId]);
  const directReplies: TaskReplyRow[] = [];
  for (const row of opts.rawChainReplies) {
    if (seenReplyIds.has(row.id)) continue;
    seenReplyIds.add(row.id);
    directReplies.push(toReplyRow(row));
  }
  const thread = opts.childThreads[0] ?? null;
  const threadPage = thread ? sliceNewestPage(opts.rawThreadReplies, opts.pageLimit) : { rows: [], hasMore: false };
  const sourceAttachments = opts.sourceAttachmentRows.map((r) => ({ ...r, targetId: opts.channelId }));
  return {
    events,
    hasMoreEvents,
    directReplies,
    threadReplies: threadPage.rows.map(toReplyRow),
    hasMoreThreadReplies: threadPage.hasMore,
    threadChannelId: thread?.id ?? null,
    threadArchived: Boolean(thread?.archived),
    sourceHasAttachments: sourceAttachments.length > 0,
    sourceAttachments,
  };
}

export async function getOwnerBotTaskDetailPreflight(
  db: Database,
  ownerUserId: string,
  messageId: string,
) {
  const { ownedBotsQuery, sourceMessageQuery, authQuery } = buildTaskDetailPreflightQueries(
    db,
    ownerUserId,
    messageId,
  );
  const [ownedBots, messageRows, authRows] = await runBatch(db, [
    ownedBotsQuery,
    sourceMessageQuery,
    authQuery,
  ]);
  return {
    ownedBots,
    sourceMessage: messageRows[0] ?? null,
    authRow: authRows[0],
  };
}

export async function getOwnerBotTaskDetailData(
  db: Database,
  opts: {
    ownerUserId?: string;
    botIds: readonly string[];
    messageId: string;
    channelId: string;
    includeDoneEvents?: boolean;
    sourceReplyToId?: string | null;
    before?: BotTaskDetailCursor;
    limit?: number;
  },
) {
  const uniqueBotIds = [...new Set(opts.botIds)];
  if (uniqueBotIds.length === 0) {
    return {
      activeMarks: [],
      doneEvents: [],
      events: [],
      hasMoreEvents: false,
      directReplies: [],
      threadReplies: [],
      hasMoreThreadReplies: false,
      threadChannelId: null as string | null,
      threadArchived: false,
      sourceHasAttachments: false,
      sourceAttachments: [],
      sourceReplyTo: null,
    };
  }

  const pageLimit = clampDetailLimit(opts.limit);
  const eventBeforeCond = beforeCursorCond(communityBotTaskEvent.createdAt, communityBotTaskEvent.id, opts.before);
  const messageBeforeCond = beforeCursorCond(communityMessage.createdAt, communityMessage.id, opts.before);
  const ownedBotIdsJson = JSON.stringify(uniqueBotIds);
  const ownedBotEventFilter = buildOwnedBotEventIdSql(ownedBotIdsJson);
  const channelIdSql = sql`${opts.channelId}`;

  const detailMarksRead = applyFlatChannelReadableFilter(
    db
      .select({
        botId: communityMessageMark.userId,
        note: communityMessageMark.note,
        blocked: communityMessageMark.blocked,
        blockedBy: communityMessageMark.blockedBy,
        hold: communityMessageMark.hold,
        holdBy: communityMessageMark.holdBy,
        createdAt: communityMessageMark.createdAt,
        updatedAt: communityMessageMark.updatedAt,
      })
      .from(sql`json_each(${ownedBotIdsJson}) AS owned_bot`)
      .crossJoin(communityMessageMark)
      .innerJoin(communityChannel, eq(communityChannel.id, communityMessageMark.channelId)),
    "dbt_mk",
    communityMessageMark.userId,
  );
  const detailDoneRead = applyFlatChannelReadableFilter(
    db
      .select({
        id: communityBotTaskEvent.id,
        botId: communityBotTaskEvent.botId,
        note: communityBotTaskEvent.note,
        createdAt: communityBotTaskEvent.createdAt,
      })
      .from(communityBotTaskEvent)
      .innerJoin(communityChannel, eq(communityChannel.id, communityBotTaskEvent.channelId)),
    "dbt_dn",
    communityBotTaskEvent.botId,
  );
  const { childThreadsQuery, rawThreadRepliesQuery } = buildTaskDetailThreadQueries(
    db,
    opts.messageId,
    channelIdSql,
    messageBeforeCond,
    pageLimit,
  );

  const plan = createBatchPlan();
  const activeMarksSlot = plan.add(
    detailMarksRead.query.where(and(
      eq(communityMessageMark.messageId, opts.messageId),
      eq(communityMessageMark.userId, sql<string>`CAST(owned_bot.value AS TEXT)`),
      detailMarksRead.where,
    )),
  );
  const doneEventsSlot = plan.addIf(
    opts.includeDoneEvents !== false,
    () =>
      detailDoneRead.query
        .where(and(
          eq(communityBotTaskEvent.messageId, opts.messageId),
          DONE_BOT_TASK_EVENT_SQL,
          ownedBotEventFilter,
          ...(opts.ownerUserId ? [sql`+${communityBotTaskEvent.ownerUserId} = ${opts.ownerUserId}`] : []),
          detailDoneRead.where,
        ))
        .orderBy(desc(communityBotTaskEvent.createdAt), desc(communityBotTaskEvent.id))
        .limit(50),
    [],
  );
  const rawEventsSlot = plan.add(
    db
      .select({
        id: communityBotTaskEvent.id,
        botId: communityBotTaskEvent.botId,
        kind: communityBotTaskEvent.kind,
        note: communityBotTaskEvent.note,
        blockedBy: communityBotTaskEvent.blockedBy,
        createdAt: communityBotTaskEvent.createdAt,
      })
      .from(communityBotTaskEvent)
      .where(and(
        eq(communityBotTaskEvent.messageId, opts.messageId),
        ownedBotEventFilter,
        ...(opts.ownerUserId ? [sql`+${communityBotTaskEvent.ownerUserId} = ${opts.ownerUserId}`] : []),
        ...(eventBeforeCond ? [eventBeforeCond] : []),
      ))
      .orderBy(desc(communityBotTaskEvent.createdAt), desc(communityBotTaskEvent.id))
      .limit(pageLimit + 1),
  );
  const rawChainRepliesSlot = plan.add(
    buildTaskDetailChainRepliesQuery(db, opts.messageId, channelIdSql, messageBeforeCond),
  );
  const childThreadsSlot = plan.add(childThreadsQuery);
  const rawThreadRepliesSlot = plan.add(rawThreadRepliesQuery);
  const sourceAttachmentSlot = plan.add(buildTaskDetailSourceAttachmentsQuery(db, opts.messageId));
  const sourceReplyToSlot = plan.addIf(
    Boolean(opts.sourceReplyToId),
    () =>
      db
        .select({
          id: communityMessage.id,
          channelId: communityMessage.channelId,
          authorId: communityMessage.authorId,
          content: communityMessage.content,
          authorName: sql<string>`${user.name}`.as("author_name"),
        })
        .from(communityMessage)
        .innerJoin(user, eq(communityMessage.authorId, user.id))
        .where(and(
          eq(communityMessage.id, opts.sourceReplyToId!),
          eq(communityMessage.channelId, opts.channelId),
          isNull(communityMessage.deletedAt),
        ))
        .limit(1),
    [],
  );

  const batch = await plan.execute(db);
  return {
    activeMarks: batch.get(activeMarksSlot),
    doneEvents: batch.get(doneEventsSlot),
    ...finalizeTaskDetailCollections({
      messageId: opts.messageId,
      channelId: opts.channelId,
      pageLimit,
      rawEvents: batch.get(rawEventsSlot),
      rawChainReplies: batch.get(rawChainRepliesSlot),
      childThreads: batch.get(childThreadsSlot),
      rawThreadReplies: batch.get(rawThreadRepliesSlot),
      sourceAttachmentRows: batch.get(sourceAttachmentSlot),
    }),
    sourceReplyTo: batch.get(sourceReplyToSlot)[0] ?? null,
  };
}

// Single-wave preflight + detail hydration batch for GET /api/community/bots/tasks/:messageId
// (merges Wave 1 preflight, ownerUser PK lookup, and Wave 2 detail reads into 1 D1 RTT).
export async function getOwnerBotTaskDetailBundle(
  db: Database,
  opts: {
    ownerUserId: string;
    messageId: string;
    before?: BotTaskDetailCursor;
    limit?: number;
  },
) {
  const pageLimit = clampDetailLimit(opts.limit);
  const eventBeforeCond = beforeCursorCond(communityBotTaskEvent.createdAt, communityBotTaskEvent.id, opts.before);
  const messageBeforeCond = beforeCursorCond(communityMessage.createdAt, communityMessage.id, opts.before);
  const sourceChannelIdSql = sql`(SELECT channel_id FROM community_message WHERE id = ${opts.messageId} LIMIT 1)`;
  const boundBotUser = alias(user, "dbt_bbu");
  const { ownedBotsQuery, sourceMessageQuery, authQuery } = buildTaskDetailPreflightQueries(
    db,
    opts.ownerUserId,
    opts.messageId,
  );
  const detailMarksRead = applyFlatChannelReadableFilter(
    db
      .select({
        botId: communityMessageMark.userId,
        note: communityMessageMark.note,
        blocked: communityMessageMark.blocked,
        blockedBy: communityMessageMark.blockedBy,
        hold: communityMessageMark.hold,
        holdBy: communityMessageMark.holdBy,
        createdAt: communityMessageMark.createdAt,
        updatedAt: communityMessageMark.updatedAt,
      })
      .from(communityMessageMark)
      .innerJoin(communityChannel, eq(communityChannel.id, communityMessageMark.channelId)),
    "dbt_mk",
    communityMessageMark.userId,
  );
  const detailDoneRead = applyFlatChannelReadableFilter(
    db
      .select({
        id: communityBotTaskEvent.id,
        botId: communityBotTaskEvent.botId,
        note: communityBotTaskEvent.note,
        createdAt: communityBotTaskEvent.createdAt,
      })
      .from(communityBotTaskEvent)
      .crossJoin(communityBotBinding)
      .innerJoin(communityChannel, eq(communityChannel.id, communityBotTaskEvent.channelId)),
    "dbt_dn",
    communityBotTaskEvent.botId,
  );
  const { childThreadsQuery, rawThreadRepliesQuery } = buildTaskDetailThreadQueries(
    db,
    opts.messageId,
    sourceChannelIdSql,
    messageBeforeCond,
    pageLimit,
  );

  const [
    ownedBots,
    ownerRows,
    messageRows,
    authRows,
    activeMarks,
    doneEvents,
    rawEvents,
    rawChainReplies,
    childThreads,
    rawThreadReplies,
    sourceAttachmentRows,
    sourceReplyToRows,
  ] = await runBatch(db, [
    ownedBotsQuery,
    db
      .select({
        id: user.id,
        name: user.name,
        image: user.image,
        avatarVersion: user.avatarVersion,
      })
      .from(user)
      .where(and(eq(user.id, opts.ownerUserId), isNull(user.deletedAt)))
      .limit(1),
    sourceMessageQuery,
    authQuery,
    detailMarksRead.query.where(and(
      eq(communityMessageMark.messageId, opts.messageId),
      detailMarksRead.where,
    )),
    detailDoneRead.query
      .where(and(
        eq(communityBotTaskEvent.messageId, opts.messageId),
        DONE_BOT_TASK_EVENT_SQL,
        sql`+${communityBotTaskEvent.ownerUserId} = ${opts.ownerUserId}`,
        eq(communityBotBinding.userId, communityBotTaskEvent.botId),
        detailDoneRead.where,
      ))
      .orderBy(desc(communityBotTaskEvent.createdAt), desc(communityBotTaskEvent.id))
      .limit(50),
    db
      .select({
        id: communityBotTaskEvent.id,
        botId: communityBotTaskEvent.botId,
        kind: communityBotTaskEvent.kind,
        note: communityBotTaskEvent.note,
        blockedBy: communityBotTaskEvent.blockedBy,
        createdAt: communityBotTaskEvent.createdAt,
      })
      .from(communityBotTaskEvent)
      .crossJoin(communityBotBinding)
      .crossJoin(boundBotUser)
      .where(and(
        eq(communityBotTaskEvent.messageId, opts.messageId),
        sql`+${communityBotTaskEvent.ownerUserId} = ${opts.ownerUserId}`,
        eq(communityBotBinding.userId, communityBotTaskEvent.botId),
        eq(boundBotUser.id, communityBotBinding.userId),
        eq(boundBotUser.isBot, true),
        eq(boundBotUser.ownerUserId, opts.ownerUserId),
        isNull(boundBotUser.deletedAt),
        ...(eventBeforeCond ? [eventBeforeCond] : []),
      ))
      .orderBy(desc(communityBotTaskEvent.createdAt), desc(communityBotTaskEvent.id))
      .limit(pageLimit + 1),
    buildTaskDetailChainRepliesQuery(db, opts.messageId, sourceChannelIdSql, messageBeforeCond),
    childThreadsQuery,
    rawThreadRepliesQuery,
    buildTaskDetailSourceAttachmentsQuery(db, opts.messageId),
    db
      .select({
        id: communityMessage.id,
        channelId: communityMessage.channelId,
        authorId: communityMessage.authorId,
        content: communityMessage.content,
        authorName: sql<string>`${user.name}`.as("author_name"),
      })
      .from(communityMessage)
      .innerJoin(user, eq(communityMessage.authorId, user.id))
      .where(and(
        eq(
          communityMessage.id,
          sql`(SELECT reply_to_id FROM community_message WHERE id = ${opts.messageId} LIMIT 1)`,
        ),
        eq(communityMessage.channelId, sourceChannelIdSql),
        isNull(communityMessage.deletedAt),
      ))
      .limit(1),
  ]);

  const sourceMessage = messageRows[0] ?? null;
  const channelId = sourceMessage?.channelId ?? "";
  return {
    ownedBots,
    ownerUser: ownerRows[0] ?? null,
    sourceMessage,
    authRow: authRows[0],
    activeMarks,
    doneEvents,
    ...finalizeTaskDetailCollections({
      messageId: opts.messageId,
      channelId,
      pageLimit,
      rawEvents,
      rawChainReplies,
      childThreads,
      rawThreadReplies,
      sourceAttachmentRows,
    }),
    sourceReplyTo: sourceReplyToRows[0] ?? null,
  };
}

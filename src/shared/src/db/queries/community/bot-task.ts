import {
  and,
  asc,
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
  communityAttachment,
  communityBotTaskEvent,
  DONE_BOT_TASK_EVENT_SQL,
  communityChannel,
  communityMessage,
  communityMessageAttachment,
  communityMessageMark,
} from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { createBatchPlan, runBatch } from "../../batch";
import { buildChannelIdAuthQuery } from "../../../community/kernel/authorize";
import { jsonTextSet } from "../json-set";
import type { BatchItem } from "drizzle-orm/batch";
import { applyFlatChannelReadableFilter } from "./channel-readable-sql";
import {
  buildHasBotChannelFollowQuery,
  buildSetBotChannelFollowStatement,
} from "./bot-follow";
import {
  buildListFollowingMarksQueries,
  finalizeOtherBotMarks,
  listOtherBotMarks,
  mergeFollowingMarkRows,
  serializeBlockedByIds,
} from "./mark";

export const BOT_TASK_EVENT_KINDS = ["marked", "progress", "blocked", "hold", "resumed", "done"] as const;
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

export function buildAppendBotTaskEventStatements(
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
  const shouldPrune = input.kind === "done" || id.charCodeAt(0) % BOT_TASK_PRUNE_INTERVAL === 0;
  const statements = shouldPrune
    ? [insertStmt, buildPruneBotTaskEventsStatement(db, input.botId, input.messageId)]
    : [insertStmt];
  return { id, createdAt, statements };
}

export async function batchPostMarkFollowAndTask(
  db: Database,
  input: {
    botId: string;
    messageId: string;
    channelId: string;
    serverId: string | null;
    forumOpenerMessageId: string | null;
    includeOtherMarks: boolean;
    persistFollow: boolean;
    taskEvent: Parameters<typeof buildAppendBotTaskEventStatements>[1] | null;
  },
) {
  const plan = createBatchPlan();
  const otherMarksSlot = plan.addIf(
    input.includeOtherMarks,
    () =>
      listOtherBotMarks(db, input.botId, [input.messageId], {
        asBatchItem: true,
      }) as unknown as BatchItem<"sqlite"> & ReturnType<typeof listOtherBotMarks>,
    [] as never,
  );
  const followQueries = buildListFollowingMarksQueries(db, {
    userId: input.botId,
    channelId: input.channelId,
    forumOpenerMessageId: input.forumOpenerMessageId,
  });
  const channelMarksSlot = plan.add(followQueries.channelQuery);
  const openerMarksSlot = plan.addIf(Boolean(followQueries.openerQuery), () => followQueries.openerQuery!, []);
  const hasFollowSlot = plan.add(
    buildHasBotChannelFollowQuery(db, { botId: input.botId, channelId: input.channelId }),
  );
  const followNow = new Date().toISOString();
  if (input.persistFollow) {
    plan.add(
      buildSetBotChannelFollowStatement(db, {
        botId: input.botId,
        channelId: input.channelId,
        serverId: input.serverId,
        now: followNow,
      }),
    );
  }
  if (input.taskEvent) {
    for (const stmt of buildAppendBotTaskEventStatements(db, input.taskEvent).statements) {
      plan.add(stmt);
    }
  }
  const batchRes = await plan.execute(db);
  const peers = input.includeOtherMarks
    ? await finalizeOtherBotMarks(db, input.botId, batchRes.get(otherMarksSlot))
    : null;
  return {
    peers,
    activeMarks: mergeFollowingMarkRows(
      batchRes.get(openerMarksSlot),
      batchRes.get(channelMarksSlot),
      followQueries.limit,
    ),
    wasFollowing: batchRes.get(hasFollowSlot).length > 0,
    followNow,
  };
}

export async function appendBotTaskEvent(
  db: Database,
  input: Parameters<typeof buildAppendBotTaskEventStatements>[1],
) {
  const { id, createdAt, statements } = buildAppendBotTaskEventStatements(db, input);
  // Stateless probabilistic 1-in-10 prune (plus guaranteed prune on terminal 'done')
  // packed into a single atomic db.batch() -> 1 D1 wave, zero RAM state.
  if (statements.length > 1) {
    await runBatch(db, statements as [typeof statements[0], ...typeof statements]);
  } else {
    await statements[0];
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
  const activeRead = applyFlatChannelReadableFilter(
    db
      .select({ ok: sql<number>`1`.as("ok") })
      .from(sql`json_each(${JSON.stringify(uniqueBotIds)}) AS owned_bot`)
      .crossJoin(communityMessageMark)
      .innerJoin(communityMessage, eq(communityMessage.id, communityMessageMark.messageId))
      .innerJoin(communityChannel, eq(communityChannel.id, communityMessageMark.channelId)),
    "hbt_act",
    communityMessageMark.userId,
  );
  const doneRead = applyFlatChannelReadableFilter(
    db
      .select({ ok: sql<number>`1`.as("ok") })
      .from(communityBotTaskEvent)
      .innerJoin(communityMessage, eq(communityMessage.id, communityBotTaskEvent.messageId))
      .innerJoin(communityChannel, eq(communityChannel.id, communityBotTaskEvent.channelId)),
    "hbt_done",
    communityBotTaskEvent.botId,
  );
  const [activeHit, doneHit] = await runBatch(db, [
    activeRead.query
      .where(and(
        eq(communityMessageMark.userId, sql<string>`CAST(owned_bot.value AS TEXT)`),
        isNull(communityMessage.deletedAt),
        activeRead.where,
      ))
      .limit(1),
    doneRead.query
      .where(and(
        eq(communityBotTaskEvent.ownerUserId, ownerUserId),
        eq(communityBotTaskEvent.kind, "done"),
        gte(communityBotTaskEvent.createdAt, doneSinceIso),
        isNull(communityMessage.deletedAt),
        doneRead.where,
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

  const perBotQueries = uniqueBotIds.map((botId) => {
    const read = applyFlatChannelReadableFilter(
      db
        .select({
          botId: communityMessageMark.userId,
          channelId: communityMessageMark.channelId,
          messageId: communityMessageMark.messageId,
          note: communityMessageMark.note,
          blocked: communityMessageMark.blocked,
          blockedBy: communityMessageMark.blockedBy,
          hold: communityMessageMark.hold,
          holdBy: communityMessageMark.holdBy,
          createdAt: communityMessageMark.createdAt,
          updatedAt: communityMessageMark.updatedAt,
          ...taskTargetCols,
        })
        .from(communityMessageMark)
        .innerJoin(communityMessage, eq(communityMessageMark.messageId, communityMessage.id))
        .innerJoin(communityChannel, eq(communityChannel.id, communityMessageMark.channelId)),
      "lbt_act",
      botId,
    );
    return read.query
      .where(and(
        eq(communityMessageMark.userId, botId),
        isNull(communityMessage.deletedAt),
        anchorCond,
        read.where,
      ))
      .orderBy(desc(communityMessageMark.createdAt))
      .limit(maxActivePerBot);
  });

  const recentDoneRead = applyFlatChannelReadableFilter(
    db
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
      .innerJoin(communityChannel, eq(communityChannel.id, communityBotTaskEvent.channelId)),
    "lbt_done",
    communityBotTaskEvent.botId,
  );
  const recentDoneQuery = recentDoneRead.query
    .where(and(
      eq(communityBotTaskEvent.ownerUserId, opts.ownerUserId),
      eq(communityBotTaskEvent.kind, "done"),
      gte(communityBotTaskEvent.createdAt, opts.doneSinceIso),
      isNull(communityMessage.deletedAt),
      anchorCond,
      recentDoneRead.where,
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

  const peerMarksRead = applyFlatChannelReadableFilter(
    db
      .select({
        botId: communityMessageMark.userId,
        messageId: communityMessageMark.messageId,
        note: communityMessageMark.note,
        blocked: communityMessageMark.blocked,
        blockedBy: communityMessageMark.blockedBy,
        hold: communityMessageMark.hold,
        holdBy: communityMessageMark.holdBy,
        createdAt: communityMessageMark.createdAt,
        updatedAt: communityMessageMark.updatedAt,
      })
      .from(sql`json_each(${JSON.stringify(taskMessageIds)}) AS active_msg`)
      .crossJoin(communityMessageMark)
      .innerJoin(communityChannel, eq(communityChannel.id, communityMessageMark.channelId)),
    "lbt_peer",
    communityMessageMark.userId,
  );
  const doneParticipantsRead = applyFlatChannelReadableFilter(
    db
      .select({
        botId: communityBotTaskEvent.botId,
        messageId: communityBotTaskEvent.messageId,
        note: communityBotTaskEvent.note,
        createdAt: communityBotTaskEvent.createdAt,
      })
      .from(sql`json_each(${JSON.stringify(taskMessageIds)}) AS active_msg`)
      .crossJoin(communityBotTaskEvent)
      .innerJoin(communityChannel, eq(communityChannel.id, communityBotTaskEvent.channelId)),
    "lbt_dp",
    communityBotTaskEvent.botId,
  );
  const [activePeerMarks, activeDoneParticipants] = taskMessageIds.length > 0
    ? await runBatch(db, [
        peerMarksRead.query.where(and(
          eq(communityMessageMark.messageId, sql<string>`CAST(active_msg.value AS TEXT)`),
          sql`+${peerMarksRead.viewerUser.isBot} = 1`,
          peerMarksRead.where,
        )),
        doneParticipantsRead.query.where(and(
          eq(communityBotTaskEvent.messageId, sql<string>`CAST(active_msg.value AS TEXT)`),
          DONE_BOT_TASK_EVENT_SQL,
          doneParticipantsRead.where,
        )),
      ])
    : [[], []];

  return { activeMarks, activePeerMarks, recentDoneEvents, activeDoneParticipants };
}

export async function getOwnerBotTaskDetailPreflight(
  db: Database,
  ownerUserId: string,
  messageId: string,
) {
  const [ownedBots, messageRows, authRows] = await runBatch(db, [
    db
      .select({
        id: user.id,
        name: user.name,
        image: user.image,
        avatarVersion: user.avatarVersion,
      })
      .from(user)
      .innerJoin(communityBotBinding, eq(communityBotBinding.userId, user.id))
      .where(and(eq(user.isBot, true), eq(user.ownerUserId, ownerUserId), isNull(user.deletedAt))),
    db
      .select(messageAuthorCoreCols)
      .from(communityMessage)
      .innerJoin(user, eq(communityMessage.authorId, user.id))
      .where(eq(communityMessage.id, messageId))
      .limit(1),
    buildChannelIdAuthQuery(
      db,
      ownerUserId,
      true,
      eq(
        communityChannel.id,
        sql`(SELECT channel_id FROM community_message WHERE id = ${messageId} LIMIT 1)`,
      ),
    ),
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
      sourceAttachments: [],
      sourceReplyTo: null,
    };
  }

  const pageLimit = clampDetailLimit(opts.limit);
  const eventBeforeCond = beforeCursorCond(communityBotTaskEvent.createdAt, communityBotTaskEvent.id, opts.before);
  const messageBeforeCond = beforeCursorCond(communityMessage.createdAt, communityMessage.id, opts.before);
  const ownedBotIdsJson = JSON.stringify(uniqueBotIds);
  const ownedBotIdFilter = sql`${communityBotTaskEvent.botId} IN (
    SELECT CAST(value AS TEXT) FROM json_each(${ownedBotIdsJson})
  )`;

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
        ...botProfileCols,
      })
      .from(communityMessageMark)
      .innerJoin(user, eq(communityMessageMark.userId, user.id))
      .innerJoin(communityChannel, eq(communityChannel.id, communityMessageMark.channelId)),
    "dbt_mk",
    communityMessageMark.userId,
    { viewerUser: user },
  );
  const detailDoneRead = applyFlatChannelReadableFilter(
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
      .innerJoin(communityChannel, eq(communityChannel.id, communityBotTaskEvent.channelId)),
    "dbt_dn",
    communityBotTaskEvent.botId,
    { viewerUser: user },
  );
  const ownerDoneRead = applyFlatChannelReadableFilter(
    db
      .select({
        id: communityBotTaskEvent.id,
        botId: communityBotTaskEvent.botId,
        note: communityBotTaskEvent.note,
        createdAt: communityBotTaskEvent.createdAt,
      })
      .from(communityBotTaskEvent)
      .innerJoin(communityChannel, eq(communityChannel.id, communityBotTaskEvent.channelId)),
    "dbt_od",
    communityBotTaskEvent.botId,
  );

  // Single-wave D1 batch: marks, done history, active-owned done probe, all event bot IDs,
  // paged events, bounded recursive reply chain (with INSTR cycle guard), child thread + paged replies,
  // source attachments, and optional source replyTo preview.
  const plan = createBatchPlan();
  const activeMarksSlot = plan.add(
    detailMarksRead.query.where(and(
      eq(communityMessageMark.messageId, opts.messageId),
      sql`+${user.isBot} = 1`,
      detailMarksRead.where,
    )),
  );
  const doneEventsSlot = plan.add(
    detailDoneRead.query
      .where(and(
        eq(communityBotTaskEvent.messageId, opts.messageId),
        DONE_BOT_TASK_EVENT_SQL,
        detailDoneRead.where,
      ))
      .orderBy(desc(communityBotTaskEvent.createdAt), desc(communityBotTaskEvent.id))
      .limit(50),
  );
  const ownerDoneSlot = plan.add(
    ownerDoneRead.query
      .where(and(
        eq(communityBotTaskEvent.messageId, opts.messageId),
        DONE_BOT_TASK_EVENT_SQL,
        ownedBotIdFilter,
        ...(opts.ownerUserId ? [sql`+${communityBotTaskEvent.ownerUserId} = ${opts.ownerUserId}`] : []),
        ownerDoneRead.where,
      ))
      .orderBy(desc(communityBotTaskEvent.createdAt), desc(communityBotTaskEvent.id))
      .limit(1),
  );
  // Seeks idx_bot_task_event_message_created without DISTINCT/TEMP B-TREE; deduped in JS for single-pass Hide-My-Bots
  const eventBotSlot = plan.add(
    db
      .select({ botId: communityBotTaskEvent.botId })
      .from(communityBotTaskEvent)
      .where(eq(communityBotTaskEvent.messageId, opts.messageId)),
  );
  const rawEventsSlot = plan.add(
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
  );
  // Single-RTT bounded recursive CTE seeking idx_message_channel_reply_seq (0 SCAN, 0 TEMP B-TREE) with INSTR cycle guard.
  // Note: bounded to BOT_TASK_REPLY_CHAIN_LIMIT (500) direct reply-chain rows.
  const rawChainRepliesSlot = plan.add(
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
  );
  const childThreadsSlot = plan.add(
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
  );
  const rawThreadRepliesSlot = plan.add(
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
  );
  const sourceAttachmentSlot = plan.add(
    db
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
        eq(communityMessageAttachment.messageId, opts.messageId),
        eq(communityAttachment.id, communityMessageAttachment.attachmentId),
      ))
      .orderBy(asc(communityMessageAttachment.position)),
  );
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
  const activeMarks = batch.get(activeMarksSlot);
  const doneEvents = batch.get(doneEventsSlot);
  const ownerDoneRows = batch.get(ownerDoneSlot);
  const eventBotRows = batch.get(eventBotSlot);
  const rawEvents = batch.get(rawEventsSlot);
  const rawChainReplies = batch.get(rawChainRepliesSlot);
  const childThreads = batch.get(childThreadsSlot);
  const rawThreadReplies = batch.get(rawThreadRepliesSlot);
  const sourceAttachmentRows = batch.get(sourceAttachmentSlot);
  const sourceReplyToRows = batch.get(sourceReplyToSlot);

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
  const sourceAttachments = sourceAttachmentRows.map((r) => ({ ...r, targetId: opts.channelId }));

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
    sourceHasAttachments: sourceAttachments.length > 0,
    sourceAttachments,
    sourceReplyTo: sourceReplyToRows[0] ?? null,
  };
}

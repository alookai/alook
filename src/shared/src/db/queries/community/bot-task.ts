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
import { alias } from "drizzle-orm/sqlite-core";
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
import { createBatchPlan, runBatch, runBatchDynamic } from "../../batch";
import { buildChannelIdAuthQuery } from "../../../community/kernel/authorize";
import { inJsonTextSetSql, jsonTextSet } from "../json-set";
import { applyFlatChannelReadableFilter, createAuthorVisibleBotPlan } from "./channel-readable-sql";
import { serializeBlockedByIds } from "./mark";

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

export type AppendBotTaskEventInput = {
  ownerUserId: string;
  botId: string;
  channelId: string;
  messageId: string;
  kind: BotTaskEventKind;
  note?: string | null;
  blockedBy?: readonly string[] | null;
  createdAt?: string;
};

function buildAppendBotTaskEventStatements(db: Database, input: AppendBotTaskEventInput) {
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
  return {
    id,
    createdAt,
    statements: shouldPrune
      ? [insertStmt, buildPruneBotTaskEventsStatement(db, input.botId, input.messageId)]
      : [insertStmt],
  };
}

export async function appendBotTaskEvent(db: Database, input: AppendBotTaskEventInput) {
  const { id, createdAt, statements } = buildAppendBotTaskEventStatements(db, input);
  // Stateless probabilistic 1-in-10 prune (plus guaranteed prune on terminal 'done')
  // packed into a single atomic db.batch() -> 1 D1 wave, zero RAM state.
  if (statements.length > 1) {
    await runBatch(db, [statements[0]!, statements[1]!]);
  } else {
    await statements[0]!;
  }
  return { id, createdAt };
}

export async function appendBotTaskEventsBatch(
  db: Database,
  inputs: readonly AppendBotTaskEventInput[],
): Promise<void> {
  if (inputs.length === 0) return;
  const statements = inputs.flatMap((input) => buildAppendBotTaskEventStatements(db, input).statements);
  await runBatchDynamic(db, statements);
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
  channelId: string | readonly string[],
  childIds: SQLWrapper,
  userId: string,
  removedUserIds: readonly string[],
  cascadeGuards: readonly SQL[],
) {
  const topIds = Array.isArray(channelId) ? channelId : [channelId];
  return db.delete(communityBotTaskEvent).where(and(
    removedUserIds.length > 1
      ? inArray(communityBotTaskEvent.botId, jsonTextSet(db, removedUserIds))
      : eq(communityBotTaskEvent.botId, userId),
    or(
      inJsonTextSetSql(communityBotTaskEvent.channelId, topIds),
      inArray(communityBotTaskEvent.channelId, childIds),
    ),
    ...cascadeGuards,
  ));
}

const msgAuthor = alias(user, "msg_author");

function buildOwnerTaskMarkEligibilitySql(isHumanOrHiddenBotWhere: SQL<boolean>, ownerUserId: string): SQL {
  return or(
    isHumanOrHiddenBotWhere,
    and(
      sql`${communityMessageMark.blocked} != 0`,
      isNotNull(communityMessageMark.blockedBy),
      sql`EXISTS (
        SELECT 1
        FROM json_each(
          CASE
            WHEN json_valid(${communityMessageMark.blockedBy}) AND json_type(${communityMessageMark.blockedBy}) = 'array'
            THEN ${communityMessageMark.blockedBy}
            ELSE '[]'
          END
        ) AS bb
        WHERE bb.value = ${ownerUserId}
      )`,
    ),
  )!;
}

function buildOwnedBotEventIdSql(ownedBotIdsJson: string): SQL {
  return sql`+${communityBotTaskEvent.botId} IN (SELECT CAST(value AS TEXT) FROM json_each(${ownedBotIdsJson}))`;
}

export async function hasOwnerBotTasks(
  db: Database,
  ownerUserId: string,
  botIds: readonly string[],
  doneSinceIso: string,
): Promise<boolean> {
  const uniqueBotIds = [...new Set(botIds)];
  if (uniqueBotIds.length === 0) return false;
  const ownedBotIdsJson = JSON.stringify(uniqueBotIds);
  const activeAuthorVis = createAuthorVisibleBotPlan("hbt_act_avb", ownerUserId, { author: msgAuthor });
  const activeRead = applyFlatChannelReadableFilter(
    activeAuthorVis.apply(
      db
        .select({ ok: sql<number>`1`.as("ok") })
        .from(sql`json_each(${ownedBotIdsJson}) AS owned_bot`)
        .crossJoin(communityMessageMark)
        .innerJoin(communityMessage, eq(communityMessage.id, communityMessageMark.messageId))
        .innerJoin(msgAuthor, eq(msgAuthor.id, communityMessage.authorId))
        .innerJoin(communityChannel, eq(communityChannel.id, communityMessageMark.channelId)),
    ),
    "hbt_act",
    communityMessageMark.userId,
  );
  const doneAuthorVis = createAuthorVisibleBotPlan("hbt_done_avb", ownerUserId, { author: msgAuthor });
  const doneRead = applyFlatChannelReadableFilter(
    doneAuthorVis.apply(
      db
        .select({ ok: sql<number>`1`.as("ok") })
        .from(communityBotTaskEvent)
        .innerJoin(communityMessage, eq(communityMessage.id, communityBotTaskEvent.messageId))
        .innerJoin(msgAuthor, eq(msgAuthor.id, communityMessage.authorId))
        .innerJoin(communityChannel, eq(communityChannel.id, communityBotTaskEvent.channelId)),
    ),
    "hbt_done",
    communityBotTaskEvent.botId,
  );
  const [activeHit, doneHit] = await runBatch(db, [
    activeRead.query
      .where(and(
        eq(communityMessageMark.userId, sql<string>`CAST(owned_bot.value AS TEXT)`),
        isNull(communityMessage.deletedAt),
        buildOwnerTaskMarkEligibilitySql(activeAuthorVis.isHumanOrHiddenBotWhere, ownerUserId),
        activeRead.where,
      ))
      .limit(1),
    doneRead.query
      .where(and(
        eq(communityBotTaskEvent.ownerUserId, ownerUserId),
        eq(communityBotTaskEvent.kind, "done"),
        gte(communityBotTaskEvent.createdAt, doneSinceIso),
        buildOwnedBotEventIdSql(ownedBotIdsJson),
        doneAuthorVis.isHumanOrHiddenBotWhere,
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
  authorId: communityMessage.authorId,
  authorName: sql<string>`${msgAuthor.name}`.as("author_name"),
  authorImage: sql<string | null>`${msgAuthor.image}`.as("author_image"),
  authorAvatarVersion: sql<number | null>`${msgAuthor.avatarVersion}`.as("author_avatar_version"),
  channelName: communityChannel.name,
  channelType: communityChannel.type,
  serverId: communityChannel.serverId,
  parentChannelId: communityChannel.parentChannelId,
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
      recentDoneEvents: [],
    };
  }
  const maxActivePerBot = opts.maxActivePerBot ?? 100;
  const maxDone = opts.maxDone ?? 60;
  const ownedBotIdsJson = JSON.stringify(uniqueBotIds);
  const anchorCond = inArray(
    sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`,
    jsonTextSet(db, uniqueAnchorIds),
  );

  const perBotQueries = uniqueBotIds.map((botId) => {
    const actAuthorVis = createAuthorVisibleBotPlan("lbt_act_avb", opts.ownerUserId, { author: msgAuthor });
    const read = applyFlatChannelReadableFilter(
      actAuthorVis.apply(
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
            messageAuthorIsVisibleBot: actAuthorVis.isVisibleBotSelect.as("message_author_is_visible_bot"),
            ...taskTargetCols,
          })
          .from(communityMessageMark)
          .innerJoin(communityMessage, eq(communityMessageMark.messageId, communityMessage.id))
          .innerJoin(msgAuthor, eq(msgAuthor.id, communityMessage.authorId))
          .innerJoin(communityChannel, eq(communityChannel.id, communityMessageMark.channelId)),
      ),
      "lbt_act",
      botId,
    );
    return read.query
      .where(and(
        eq(communityMessageMark.userId, botId),
        isNull(communityMessage.deletedAt),
        buildOwnerTaskMarkEligibilitySql(actAuthorVis.isHumanOrHiddenBotWhere, opts.ownerUserId),
        anchorCond,
        read.where,
      ))
      .orderBy(desc(communityMessageMark.createdAt))
      .limit(maxActivePerBot);
  });

  const doneAuthorVis = createAuthorVisibleBotPlan(
    "lbt_done_avb",
    opts.ownerUserId,
    { author: msgAuthor },
  );
  const doneBaseWhere = and(
    eq(communityBotTaskEvent.ownerUserId, opts.ownerUserId),
    eq(communityBotTaskEvent.kind, "done"),
    gte(communityBotTaskEvent.createdAt, opts.doneSinceIso),
    buildOwnedBotEventIdSql(ownedBotIdsJson),
    doneAuthorVis.isHumanOrHiddenBotWhere,
    isNull(communityMessage.deletedAt),
    anchorCond,
  );
  const buildDoneBaseSelect = () =>
    doneAuthorVis.apply(
      db
        .select({
          botId: communityBotTaskEvent.botId,
          channelId: communityBotTaskEvent.channelId,
          messageId: communityBotTaskEvent.messageId,
          note: communityBotTaskEvent.note,
          createdAt: communityBotTaskEvent.createdAt,
          messageAuthorIsVisibleBot: doneAuthorVis.isVisibleBotSelect.as(
            "message_author_is_visible_bot",
          ),
          ...taskTargetCols,
        })
        .from(communityBotTaskEvent)
        .innerJoin(communityMessage, eq(communityBotTaskEvent.messageId, communityMessage.id))
        .innerJoin(msgAuthor, eq(msgAuthor.id, communityMessage.authorId))
        .innerJoin(communityChannel, eq(communityChannel.id, communityBotTaskEvent.channelId)),
    );

  // Bound raw candidates first and evaluate the multi-join readability filter once
  // per distinct (bot_id, channel_id) pair; fall back to full filter only if the
  // bounded window hit maxDone and dropped a revoked-channel row.
  const rawDoneCte = db.$with("lbt_done_raw").as(
    buildDoneBaseSelect()
      .where(doneBaseWhere)
      .orderBy(desc(communityBotTaskEvent.createdAt))
      .limit(maxDone),
  );
  const distinctPairsCte = db.$with("lbt_done_pairs").as(
    db
      .selectDistinct({
        botId: rawDoneCte.botId,
        channelId: rawDoneCte.channelId,
      })
      .from(rawDoneCte),
  );
  const readablePairPlan = applyFlatChannelReadableFilter(
    db
      .select({
        botId: distinctPairsCte.botId,
        channelId: distinctPairsCte.channelId,
      })
      .from(distinctPairsCte)
      .innerJoin(communityChannel, eq(communityChannel.id, distinctPairsCte.channelId)),
    "lbt_done",
    distinctPairsCte.botId,
  );
  const readablePairsCte = db.$with("lbt_done_readable").as(
    readablePairPlan.query.where(readablePairPlan.where),
  );
  const recentDoneQuery = db
    .with(rawDoneCte, distinctPairsCte, readablePairsCte)
    .select({
      botId: rawDoneCte.botId,
      channelId: rawDoneCte.channelId,
      messageId: rawDoneCte.messageId,
      note: rawDoneCte.note,
      createdAt: rawDoneCte.createdAt,
      messageAuthorIsVisibleBot: rawDoneCte.messageAuthorIsVisibleBot,
      messageContent: rawDoneCte.messageContent,
      messageSeq: rawDoneCte.messageSeq,
      messageCreatedAt: rawDoneCte.messageCreatedAt,
      authorId: rawDoneCte.authorId,
      authorName: rawDoneCte.authorName,
      authorImage: rawDoneCte.authorImage,
      authorAvatarVersion: rawDoneCte.authorAvatarVersion,
      channelName: rawDoneCte.channelName,
      channelType: rawDoneCte.channelType,
      serverId: rawDoneCte.serverId,
      parentChannelId: rawDoneCte.parentChannelId,
      isReadable: sql<number>`CASE WHEN ${readablePairsCte.channelId} IS NOT NULL THEN 1 ELSE 0 END`
        .as("is_readable"),
    })
    .from(rawDoneCte)
    .leftJoin(
      readablePairsCte,
      and(
        eq(readablePairsCte.botId, rawDoneCte.botId),
        eq(readablePairsCte.channelId, rawDoneCte.channelId),
      ),
    )
    .orderBy(desc(rawDoneCte.createdAt));

  const [rawRecentDone, ...perBotResults] = await runBatch(db, [recentDoneQuery, ...perBotQueries]);
  const activeMarks = (perBotResults as Array<Awaited<(typeof perBotQueries)[number]>>).flat();
  const readableDone = rawRecentDone
    .filter((row) => row.isReadable === 1)
    .map(({ isReadable: _isReadable, ...row }) => row);
  const recentDoneEvents =
    rawRecentDone.length === maxDone && readableDone.length < maxDone
      ? await (() => {
          const fullRead = applyFlatChannelReadableFilter(
            buildDoneBaseSelect(),
            "lbt_done_fb",
            communityBotTaskEvent.botId,
          );
          return fullRead.query
            .where(and(doneBaseWhere, fullRead.where))
            .orderBy(desc(communityBotTaskEvent.createdAt))
            .limit(maxDone);
        })()
      : readableDone;

  return { activeMarks, recentDoneEvents };
}

export async function getOwnerBotTaskDetailPreflight(
  db: Database,
  ownerUserId: string,
  messageId: string,
) {
  const preflightAuthorVis = createAuthorVisibleBotPlan("dbt_pre_avb", ownerUserId, { author: user });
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
    preflightAuthorVis.apply(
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
    includeDoneEvents?: boolean;
    includeOwnerUser?: boolean;
    sourceReplyToId?: string | null;
    before?: BotTaskDetailCursor;
    limit?: number;
  },
) {
  const uniqueBotIds = [...new Set(opts.botIds)];
  if (uniqueBotIds.length === 0) {
    return {
      ...(opts.includeOwnerUser
        ? { ownerUser: null as { id: string; name: string; image: string | null; avatarVersion: number } | null }
        : {}),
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

  // Single-wave D1 batch scoped strictly to owned bots: active marks, optional done history,
  // paged events, bounded recursive reply chain (with INSTR cycle guard), child thread + paged replies,
  // source attachments, and optional source replyTo preview.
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
  const ownerUserSlot = plan.addIf(
    Boolean(opts.includeOwnerUser && opts.ownerUserId),
    () =>
      db
        .select({
          id: user.id,
          name: user.name,
          image: user.image,
          avatarVersion: user.avatarVersion,
        })
        .from(user)
        .where(and(eq(user.id, opts.ownerUserId!), isNull(user.deletedAt)))
        .limit(1),
    [],
  );

  const batch = await plan.execute(db);
  const activeMarks = batch.get(activeMarksSlot);
  const doneEvents = batch.get(doneEventsSlot);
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
  const sourceAttachments = sourceAttachmentRows.map((r) => ({ ...r, targetId: opts.channelId }));

  return {
    ...(opts.includeOwnerUser ? { ownerUser: batch.get(ownerUserSlot)[0] ?? null } : {}),
    activeMarks,
    doneEvents,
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

export async function getTaskAutoUnblockContext(
  db: Database,
  opts: {
    ownerUserId: string;
    taskMessageId: string;
  },
) {
  const authorVis = createAuthorVisibleBotPlan("tau_avb", opts.ownerUserId, { author: msgAuthor });
  const [replierRows, taskMessageRows, blockedMarks] = await runBatch(db, [
    db
      .select({
        id: user.id,
        name: user.name,
        discriminator: user.discriminator,
        isBot: user.isBot,
      })
      .from(user)
      .where(and(eq(user.id, opts.ownerUserId), isNull(user.deletedAt)))
      .limit(1),
    authorVis.apply(
      db
        .select({
          id: communityMessage.id,
          channelId: communityMessage.channelId,
          seq: communityMessage.seq,
          deletedAt: communityMessage.deletedAt,
          authorIsVisibleBot: authorVis.isVisibleBotSelect.as("author_is_visible_bot"),
        })
        .from(communityMessage)
        .innerJoin(msgAuthor, eq(msgAuthor.id, communityMessage.authorId))
        .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId)),
    )
      .where(eq(communityMessage.id, opts.taskMessageId))
      .limit(1),
    db
      .select({
        id: communityMessageMark.id,
        botId: communityMessageMark.userId,
        channelId: communityMessageMark.channelId,
        note: communityMessageMark.note,
        following: communityMessageMark.following,
        blockedBy: communityMessageMark.blockedBy,
      })
      .from(communityMessageMark)
      .innerJoin(user, eq(user.id, communityMessageMark.userId))
      .where(and(
        eq(communityMessageMark.messageId, opts.taskMessageId),
        eq(communityMessageMark.blocked, 1),
        eq(communityMessageMark.hold, 0),
        eq(user.isBot, true),
        eq(user.ownerUserId, opts.ownerUserId),
        isNull(user.deletedAt),
      )),
  ]);
  return {
    replier: replierRows[0] ?? null,
    taskMessage: taskMessageRows[0] ?? null,
    blockedMarks,
  };
}

export type UpdateBotMarkBlockedByCasInput = {
  markId: string;
  botId: string;
  messageId: string;
  prevRawBlockedBy: string;
  nextBlocked: boolean;
  nextBlockedBy: readonly string[];
  updatedAt: string;
};

function buildUpdateBotMarkBlockedByCasStatement(db: Database, input: UpdateBotMarkBlockedByCasInput) {
  return db
    .update(communityMessageMark)
    .set({
      blocked: input.nextBlocked ? 1 : 0,
      blockedBy: serializeBlockedByIds(input.nextBlockedBy),
      updatedAt: input.updatedAt,
    })
    .where(and(
      eq(communityMessageMark.id, input.markId),
      eq(communityMessageMark.userId, input.botId),
      eq(communityMessageMark.messageId, input.messageId),
      eq(communityMessageMark.blocked, 1),
      eq(communityMessageMark.hold, 0),
      eq(communityMessageMark.blockedBy, input.prevRawBlockedBy),
    ))
    .returning({
      id: communityMessageMark.id,
      updatedAt: communityMessageMark.updatedAt,
    });
}

export async function batchUpdateBotMarksBlockedByCas(
  db: Database,
  inputs: readonly UpdateBotMarkBlockedByCasInput[],
): Promise<Array<{ id: string; updatedAt: string | null } | null>> {
  if (inputs.length === 0) return [];
  const results = (await runBatchDynamic(
    db,
    inputs.map((input) => buildUpdateBotMarkBlockedByCasStatement(db, input)),
  )) as Array<Array<{ id: string; updatedAt: string | null }>>;
  return results.map((rows) => rows[0] ?? null);
}

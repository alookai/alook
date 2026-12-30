import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { nanoid } from "nanoid";
import {
  communityBotTaskEvent,
  communityChannel,
  communityMessage,
  communityMessageMark,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatch } from "../../batch";
import { inJsonTextSetSql, jsonTextSet } from "../json-set";
import { applyFlatChannelReadableFilter, createAuthorVisibleBotPlan } from "./channel-readable-sql";
import { serializeBlockedByIds } from "./mark";

export {
  BOT_TASK_DETAIL_DEFAULT_LIMIT,
  BOT_TASK_DETAIL_MAX_LIMIT,
  BOT_TASK_REPLY_CHAIN_LIMIT,
  BOT_TASK_REPLY_CHAIN_MAX_DEPTH,
  getOwnerBotTaskDetailBundle,
  getOwnerBotTaskDetailData,
  getOwnerBotTaskDetailPreflight,
  type BotTaskDetailCursor,
} from "./bot-task-detail";

export const BOT_TASK_EVENT_KINDS = ["marked", "progress", "blocked", "hold", "resumed", "done"] as const;
export type BotTaskEventKind = (typeof BOT_TASK_EVENT_KINDS)[number];
export const BOT_TASK_MAX_EVENTS_PER_BOT_MESSAGE = 50;
export const BOT_TASK_PRUNE_INTERVAL = 10;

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

import { and, desc, eq, gte, inArray, isNotNull, isNull, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { nanoid } from "nanoid";
import { communityBotTaskEvent, communityChannel, communityMessage, communityMessageMark } from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatch } from "../../batch";
import { jsonTextSet } from "../json-set";

export const BOT_TASK_EVENT_KINDS = ["marked", "progress", "blocked", "resumed", "done"] as const;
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

const replyCols = {
  id: communityMessage.id,
  channelId: communityMessage.channelId,
  authorId: communityMessage.authorId,
  content: communityMessage.content,
  type: communityMessage.type,
  seq: communityMessage.seq,
  replyToId: communityMessage.replyToId,
  createdAt: communityMessage.createdAt,
  authorName: sql<string>`${user.name}`.as("author_name"),
  authorImage: sql<string | null>`${user.image}`.as("author_image"),
  authorAvatarVersion: sql<number | null>`${user.avatarVersion}`.as("author_avatar_version"),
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
    return { activeMarks: [], activePeerMarks: [], recentDoneEvents: [], activeDoneParticipants: [] };
  }
  const maxActivePerBot = opts.maxActivePerBot ?? 100;
  const maxDone = opts.maxDone ?? 60;
  const anchorCond = inArray(sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`, jsonTextSet(db, uniqueAnchorIds));

  const perBotQueries = uniqueBotIds.map((botId) =>
    db
      .select({
        botId: communityMessageMark.userId,
        channelId: communityMessageMark.channelId,
        messageId: communityMessageMark.messageId,
        note: communityMessageMark.note,
        blocked: communityMessageMark.blocked,
        createdAt: communityMessageMark.createdAt,
        updatedAt: communityMessageMark.updatedAt,
        ...taskTargetCols,
      })
      .from(communityMessageMark)
      .innerJoin(communityMessage, eq(communityMessageMark.messageId, communityMessage.id))
      .innerJoin(communityChannel, eq(communityChannel.id, communityMessageMark.channelId))
      .where(and(eq(communityMessageMark.userId, botId), isNull(communityMessage.deletedAt), anchorCond))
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
  const taskMessageIds = [...new Set([
    ...activeMarks.map((m) => m.messageId),
    ...(recentDoneEvents as Array<{ messageId: string }>).map((e) => e.messageId),
  ])];
  const [activePeerMarks, activeDoneParticipants] = taskMessageIds.length > 0
    ? await runBatch(db, [
        db
          .select({
            botId: communityMessageMark.userId,
            messageId: communityMessageMark.messageId,
            note: communityMessageMark.note,
            blocked: communityMessageMark.blocked,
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
  opts: { botIds: readonly string[]; messageId: string; channelId: string },
) {
  const uniqueBotIds = [...new Set(opts.botIds)];
  if (uniqueBotIds.length === 0) return { activeMarks: [], events: [], directReplies: [], threadReplies: [], threadArchived: false };

  const [activeMarks, events, directReplies, childThreads] = await runBatch(db, [
    db
      .select({
        botId: communityMessageMark.userId,
        note: communityMessageMark.note,
        blocked: communityMessageMark.blocked,
        createdAt: communityMessageMark.createdAt,
        updatedAt: communityMessageMark.updatedAt,
      })
      .from(communityMessageMark)
      .innerJoin(user, eq(communityMessageMark.userId, user.id))
      .where(and(eq(communityMessageMark.messageId, opts.messageId), eq(user.isBot, true))),
    db
      .select({
        id: communityBotTaskEvent.id,
        botId: communityBotTaskEvent.botId,
        kind: communityBotTaskEvent.kind,
        note: communityBotTaskEvent.note,
        createdAt: communityBotTaskEvent.createdAt,
      })
      .from(communityBotTaskEvent)
      .where(eq(communityBotTaskEvent.messageId, opts.messageId))
      .orderBy(desc(communityBotTaskEvent.createdAt), desc(communityBotTaskEvent.id))
      .limit(100),
    db
      .select(replyCols)
      .from(communityMessage)
      .innerJoin(user, eq(communityMessage.authorId, user.id))
      .where(and(
        eq(communityMessage.channelId, opts.channelId),
        isNotNull(communityMessage.replyToId),
        eq(communityMessage.replyToId, opts.messageId),
        isNull(communityMessage.deletedAt),
      ))
      .orderBy(desc(communityMessage.seq))
      .limit(50),
    db
      .select({ id: communityChannel.id, archived: communityChannel.archived })
      .from(communityChannel)
      .where(and(eq(communityChannel.parentChannelId, opts.channelId), eq(communityChannel.parentMessageId, opts.messageId), eq(communityChannel.type, "thread")))
      .limit(1),
  ]);

  const thread = childThreads[0] ?? null;
  const threadReplies = thread
    ? await db
        .select(replyCols)
        .from(communityMessage)
        .innerJoin(user, eq(communityMessage.authorId, user.id))
        .where(and(eq(communityMessage.channelId, thread.id), isNull(communityMessage.deletedAt)))
        .orderBy(desc(communityMessage.seq))
        .limit(50)
    : [];

  return {
    activeMarks,
    events: events.reverse(),
    directReplies: directReplies.reverse(),
    threadReplies: threadReplies.reverse(),
    threadArchived: Boolean(thread?.archived),
  };
}

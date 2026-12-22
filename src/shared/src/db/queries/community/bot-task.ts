import { and, asc, desc, eq, gte, inArray, isNull, sql, type SQLWrapper } from "drizzle-orm";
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
import { jsonTextSet } from "../json-set";

export const BOT_TASK_EVENT_KINDS = ["marked", "progress", "blocked", "resumed", "done"] as const;
export type BotTaskEventKind = (typeof BOT_TASK_EVENT_KINDS)[number];

export const BOT_TASK_MAX_EVENTS_PER_BOT_MESSAGE = 50;
export const BOT_TASK_PRUNE_INTERVAL = 10;

const pruneCounters = new Map<string, number>();

function shouldPruneBotTaskEvents(key: string): boolean {
  const existing = pruneCounters.get(key);
  if (existing === undefined) {
    if (pruneCounters.size > 1000) pruneCounters.clear();
    const phase = Math.floor(Math.random() * BOT_TASK_PRUNE_INTERVAL);
    pruneCounters.set(key, (phase + 1) % BOT_TASK_PRUNE_INTERVAL);
    return phase === 0;
  }
  pruneCounters.set(key, (existing + 1) % BOT_TASK_PRUNE_INTERVAL);
  return existing === 0;
}

export function resetBotTaskPruneCadenceForTests(): void {
  pruneCounters.clear();
}

export async function pruneBotTaskEvents(db: Database, botId: string, messageId: string): Promise<void> {
  const probe = await db
    .select({ createdAt: communityBotTaskEvent.createdAt, id: communityBotTaskEvent.id })
    .from(communityBotTaskEvent)
    .where(and(eq(communityBotTaskEvent.botId, botId), eq(communityBotTaskEvent.messageId, messageId)))
    .orderBy(desc(communityBotTaskEvent.createdAt), desc(communityBotTaskEvent.id))
    .limit(BOT_TASK_MAX_EVENTS_PER_BOT_MESSAGE + 1);
  const cutoff = probe[BOT_TASK_MAX_EVENTS_PER_BOT_MESSAGE];
  if (!cutoff) return;
  await db
    .delete(communityBotTaskEvent)
    .where(
      and(
        eq(communityBotTaskEvent.botId, botId),
        eq(communityBotTaskEvent.messageId, messageId),
        sql`(${communityBotTaskEvent.createdAt}, ${communityBotTaskEvent.id}) <= (${cutoff.createdAt}, ${cutoff.id})`,
      ),
    );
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
  await db.insert(communityBotTaskEvent).values({
    id,
    ownerUserId: input.ownerUserId,
    botId: input.botId,
    channelId: input.channelId,
    messageId: input.messageId,
    kind: input.kind,
    note: input.note ?? null,
    createdAt,
  });
  if (shouldPruneBotTaskEvents(`${input.botId}:${input.messageId}`)) {
    await pruneBotTaskEvents(db, input.botId, input.messageId);
  }
  return { id, createdAt };
}

export function buildSoftDeleteBotTaskStatements(db: Database, ownerScopedIds: SQLWrapper) {
  return [
    db.delete(communityMessageMark).where(inArray(communityMessageMark.userId, ownerScopedIds)),
    db.delete(communityBotTaskEvent).where(inArray(communityBotTaskEvent.botId, ownerScopedIds)),
  ];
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
    return { activeMarks: [], recentDoneEvents: [], activeDoneParticipants: [] };
  }
  const maxActivePerBot = opts.maxActivePerBot ?? 100;
  const maxDone = opts.maxDone ?? 30;
  const anchorSet = jsonTextSet(db, uniqueAnchorIds);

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
        messageContent: communityMessage.content,
        messageSeq: communityMessage.seq,
        messageCreatedAt: sql<string>`${communityMessage.createdAt}`.as("message_created_at"),
        channelName: communityChannel.name,
        channelType: communityChannel.type,
        serverId: communityChannel.serverId,
        parentChannelId: communityChannel.parentChannelId,
      })
      .from(communityMessageMark)
      .innerJoin(communityMessage, eq(communityMessageMark.messageId, communityMessage.id))
      .innerJoin(communityChannel, eq(communityChannel.id, communityMessageMark.channelId))
      .where(
        and(
          eq(communityMessageMark.userId, botId),
          isNull(communityMessage.deletedAt),
          inArray(sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`, anchorSet),
        ),
      )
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
      messageContent: communityMessage.content,
      messageSeq: communityMessage.seq,
      messageCreatedAt: sql<string>`${communityMessage.createdAt}`.as("message_created_at"),
      channelName: communityChannel.name,
      channelType: communityChannel.type,
      serverId: communityChannel.serverId,
      parentChannelId: communityChannel.parentChannelId,
    })
    .from(communityBotTaskEvent)
    .innerJoin(communityMessage, eq(communityBotTaskEvent.messageId, communityMessage.id))
    .innerJoin(communityChannel, eq(communityChannel.id, communityBotTaskEvent.channelId))
    .where(
      and(
        eq(communityBotTaskEvent.ownerUserId, opts.ownerUserId),
        eq(communityBotTaskEvent.kind, "done"),
        gte(communityBotTaskEvent.createdAt, opts.doneSinceIso),
        isNull(communityMessage.deletedAt),
        inArray(sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`, anchorSet),
      ),
    )
    .orderBy(desc(communityBotTaskEvent.createdAt))
    .limit(maxDone);

  const [recentDoneEvents, ...perBotResults] = await runBatch(db, [recentDoneQuery, ...perBotQueries]);
  const activeMarks = (perBotResults as Array<Awaited<(typeof perBotQueries)[number]>>).flat();

  const activeMessageIds = [...new Set(activeMarks.map((m) => m.messageId))];
  const activeDoneParticipants = activeMessageIds.length > 0
    ? await db
        .select({
          botId: communityBotTaskEvent.botId,
          messageId: communityBotTaskEvent.messageId,
          note: communityBotTaskEvent.note,
          createdAt: communityBotTaskEvent.createdAt,
        })
        .from(communityBotTaskEvent)
        .where(
          and(
            inArray(communityBotTaskEvent.messageId, jsonTextSet(db, activeMessageIds)),
            eq(communityBotTaskEvent.ownerUserId, opts.ownerUserId),
            eq(communityBotTaskEvent.kind, "done"),
          ),
        )
    : [];

  return { activeMarks, recentDoneEvents, activeDoneParticipants };
}

export async function getOwnerBotTaskDetailData(
  db: Database,
  opts: { ownerUserId: string; botIds: readonly string[]; messageId: string; channelId: string },
) {
  const uniqueBotIds = [...new Set(opts.botIds)];
  if (uniqueBotIds.length === 0) {
    return { activeMarks: [], events: [], directReplies: [], threadReplies: [] };
  }

  const replySelect = {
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
    authorIsBot: sql<boolean | null>`${user.isBot}`.as("author_is_bot"),
  };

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
      .where(
        and(
          eq(communityMessageMark.messageId, opts.messageId),
          inArray(communityMessageMark.userId, jsonTextSet(db, uniqueBotIds)),
        ),
      ),
    db
      .select({
        id: communityBotTaskEvent.id,
        botId: communityBotTaskEvent.botId,
        kind: communityBotTaskEvent.kind,
        note: communityBotTaskEvent.note,
        createdAt: communityBotTaskEvent.createdAt,
      })
      .from(communityBotTaskEvent)
      .where(
        and(
          eq(communityBotTaskEvent.messageId, opts.messageId),
          eq(communityBotTaskEvent.ownerUserId, opts.ownerUserId),
        ),
      )
      .orderBy(asc(communityBotTaskEvent.createdAt))
      .limit(100),
    db
      .select(replySelect)
      .from(communityMessage)
      .innerJoin(user, eq(communityMessage.authorId, user.id))
      .where(
        and(
          eq(communityMessage.channelId, opts.channelId),
          eq(communityMessage.replyToId, opts.messageId),
          isNull(communityMessage.deletedAt),
        ),
      )
      .limit(50),
    db
      .select({ id: communityChannel.id })
      .from(communityChannel)
      .where(
        and(
          eq(communityChannel.parentChannelId, opts.channelId),
          eq(communityChannel.parentMessageId, opts.messageId),
          eq(communityChannel.type, "thread"),
        ),
      )
      .limit(1),
  ]);

  const threadId = childThreads[0]?.id ?? null;
  const threadReplies = threadId
    ? await db
        .select(replySelect)
        .from(communityMessage)
        .innerJoin(user, eq(communityMessage.authorId, user.id))
        .where(and(eq(communityMessage.channelId, threadId), isNull(communityMessage.deletedAt)))
        .orderBy(desc(communityMessage.seq))
        .limit(50)
    : [];

  return {
    activeMarks,
    events,
    directReplies,
    threadReplies: threadReplies.reverse(),
  };
}

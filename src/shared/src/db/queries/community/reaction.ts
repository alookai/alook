import { asc, eq, and, gt, gte, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityChannelMember,
  communityReaction,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { maxInParams, queryInChunks } from "../chunk";
import { jsonTextSet } from "../json-set";

export const DEFAULT_REACTION_ACTORS_LIMIT = 100;
export const MAX_REACTION_ACTORS_LIMIT = 200;
export const DEFAULT_REACTION_SAMPLE_LIMIT = 10;

export type ReactionDetailsScope =
  | { kind: "server"; serverId: string; channelId: string }
  | { kind: "dm"; channelId: string };

export type ReactionDetailsActor = {
  userId: string;
  profile: null | {
    id: string;
    name: string;
    discriminator: string;
    image: string | null;
    avatarVersion: number;
  };
};

function mapReactionActors(rows: Array<{
  userId: string;
  id: string | null;
  name: string | null;
  discriminator: string | null;
  image: string | null;
  avatarVersion: number | null;
}>): ReactionDetailsActor[] {
  return rows.map((row) => ({
    userId: row.userId,
    profile: row.id && row.name !== null && row.discriminator !== null
      && row.avatarVersion !== null
      ? {
          id: row.id,
          name: row.name,
          discriminator: row.discriminator,
          image: row.image,
          avatarVersion: row.avatarVersion,
        }
      : null,
  }));
}

export type ReactionDetailsActorsPage = {
  actors: ReactionDetailsActor[];
  hasMore: boolean;
  cursor: string | null;
};

function parseEmojiCursor(cursor: string | undefined): { createdAt: string; userId: string } | null {
  if (!cursor) return null;
  const separator = cursor.indexOf("|");
  if (separator <= 0 || separator === cursor.length - 1) return null;
  return {
    createdAt: cursor.slice(0, separator),
    userId: cursor.slice(separator + 1),
  };
}

export async function getReactionDetailsActorsPage(
  db: Database,
  messageId: string,
  scope: ReactionDetailsScope,
  opts?: { emoji?: string; limit?: number; cursor?: string }
): Promise<ReactionDetailsActorsPage> {
  const limit = Math.max(1, Math.min(opts?.limit ?? DEFAULT_REACTION_ACTORS_LIMIT, MAX_REACTION_ACTORS_LIMIT));
  const actor = alias(user, scope.kind === "server" ? "server_reaction_actor" : "dm_reaction_actor");
  const owner = alias(user, scope.kind === "server" ? "server_reaction_owner" : "dm_reaction_owner");

  const eligible = scope.kind === "server"
    ? db
        .select({
          id: actor.id,
          name: actor.name,
          discriminator: actor.discriminator,
          image: actor.image,
          avatarVersion: actor.avatarVersion,
        })
        .from(actor)
        .innerJoin(
          communityServerMember,
          and(
            eq(communityServerMember.userId, actor.id),
            eq(communityServerMember.serverId, scope.serverId)
          )
        )
        .leftJoin(
          owner,
          and(eq(owner.id, actor.ownerUserId), isNull(owner.deletedAt))
        )
        .where(and(
          isNull(actor.deletedAt),
          or(eq(actor.isBot, false), isNotNull(owner.id))
        ))
        .as("eligible_server_reaction_actor")
    : db
        .select({
          id: actor.id,
          name: actor.name,
          discriminator: actor.discriminator,
          image: actor.image,
          avatarVersion: actor.avatarVersion,
        })
        .from(actor)
        .innerJoin(
          communityChannelMember,
          and(
            eq(communityChannelMember.userId, actor.id),
            eq(communityChannelMember.channelId, scope.channelId),
            eq(communityChannelMember.relation, "access")
          )
        )
        .leftJoin(
          owner,
          and(eq(owner.id, actor.ownerUserId), isNull(owner.deletedAt))
        )
        .where(and(
          isNull(actor.deletedAt),
          or(eq(actor.isBot, false), isNotNull(owner.id))
        ))
        .as("eligible_dm_reaction_actor");

  if (opts?.emoji) {
    const emojiCursor = parseEmojiCursor(opts.cursor);
    const conditions = [
      eq(communityReaction.messageId, messageId),
      eq(communityReaction.emoji, opts.emoji),
    ];
    if (emojiCursor) {
      conditions.push(
        gte(communityReaction.createdAt, emojiCursor.createdAt),
        or(
          gt(communityReaction.createdAt, emojiCursor.createdAt),
          and(
            eq(communityReaction.createdAt, emojiCursor.createdAt),
            gt(communityReaction.userId, emojiCursor.userId),
          ),
        )!,
      );
    }
    const rows = await db
      .select({
        userId: communityReaction.userId,
        createdAt: communityReaction.createdAt,
        id: eligible.id,
        name: eligible.name,
        discriminator: eligible.discriminator,
        image: eligible.image,
        avatarVersion: eligible.avatarVersion,
      })
      .from(communityReaction)
      .leftJoin(eligible, eq(eligible.id, communityReaction.userId))
      .where(and(...conditions))
      .orderBy(asc(communityReaction.createdAt), asc(communityReaction.userId))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const last = pageRows.at(-1);
    return {
      actors: mapReactionActors(pageRows),
      hasMore,
      cursor: hasMore && last ? `${last.createdAt}|${last.userId}` : null,
    };
  }

  const conditions = [eq(communityReaction.messageId, messageId)];
  if (opts?.cursor) {
    conditions.push(gt(communityReaction.userId, opts.cursor));
  }
  const rows = await db
    .selectDistinct({
      userId: communityReaction.userId,
      id: eligible.id,
      name: eligible.name,
      discriminator: eligible.discriminator,
      image: eligible.image,
      avatarVersion: eligible.avatarVersion,
    })
    .from(communityReaction)
    .leftJoin(eligible, eq(eligible.id, communityReaction.userId))
    .where(and(...conditions))
    .orderBy(asc(communityReaction.userId))
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows.at(-1);
  return {
    actors: mapReactionActors(pageRows),
    hasMore,
    cursor: hasMore && last ? last.userId : null,
  };
}

export async function getReactionDetailsActors(
  db: Database,
  messageId: string,
  scope: ReactionDetailsScope,
  opts?: { emoji?: string; limit?: number; cursor?: string }
): Promise<ReactionDetailsActor[]> {
  const page = await getReactionDetailsActorsPage(db, messageId, scope, opts);
  return page.actors;
}

export async function addReaction(
  db: Database,
  data: { messageId: string; userId: string; emoji: string }
) {
  const [row] = await db
    .insert(communityReaction)
    .values({
      messageId: data.messageId,
      userId: data.userId,
      emoji: data.emoji,
    })
    .returning();
  return row!;
}

export async function removeReaction(
  db: Database,
  data: { messageId: string; userId: string; emoji: string }
) {
  const [deleted] = await db
    .delete(communityReaction)
    .where(
      and(
        eq(communityReaction.messageId, data.messageId),
        eq(communityReaction.userId, data.userId),
        eq(communityReaction.emoji, data.emoji)
      )
    )
    .returning();
  return deleted ?? null;
}

export async function listReactionsByMessageIds(
  db: Database,
  messageIds: string[]
) {
  return queryInChunks(messageIds, maxInParams(0), (ids) =>
    db
      .select()
      .from(communityReaction)
      .where(inArray(communityReaction.messageId, ids))
  );
}

export type SummarizedReaction = {
  emoji: string;
  count: number;
  me: boolean;
  userIds: string[];
};

export type ReactionRawRow = {
  messageId: string;
  emoji: string;
  userId: string;
  createdAt: string;
};

export function buildSummarizeReactionsQuery(
  db: Database,
  uniqueIds: readonly string[],
) {
  return db
    .select({
      messageId: communityReaction.messageId,
      emoji: communityReaction.emoji,
      userId: communityReaction.userId,
      createdAt: communityReaction.createdAt,
    })
    .from(communityReaction)
    .where(inArray(communityReaction.messageId, jsonTextSet(db, uniqueIds)));
}

export function foldSummarizedReactions(
  rows: readonly ReactionRawRow[],
  viewerId: string,
  sampleLimit = DEFAULT_REACTION_SAMPLE_LIMIT,
): Record<string, SummarizedReaction[]> {
  if (rows.length === 0) return {};
  const boundedSample = Math.max(1, Math.min(sampleLimit, DEFAULT_REACTION_SAMPLE_LIMIT));
  type Group = {
    messageId: string;
    emoji: string;
    count: number;
    me: boolean;
    firstCreatedAt: string;
    actors: Array<{ createdAt: string; userId: string }>;
  };
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const key = `${row.messageId}\u0000${row.emoji}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        messageId: row.messageId,
        emoji: row.emoji,
        count: 0,
        me: false,
        firstCreatedAt: row.createdAt,
        actors: [],
      };
      groups.set(key, g);
    }
    g.count += 1;
    if (row.userId === viewerId) g.me = true;
    if (row.createdAt < g.firstCreatedAt) g.firstCreatedAt = row.createdAt;
    g.actors.push({ createdAt: row.createdAt, userId: row.userId });
  }

  const ordered = [...groups.values()].sort(
    (a, b) =>
      (a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0)
      || (a.firstCreatedAt < b.firstCreatedAt ? -1 : a.firstCreatedAt > b.firstCreatedAt ? 1 : 0)
      || (a.emoji < b.emoji ? -1 : a.emoji > b.emoji ? 1 : 0),
  );
  const out: Record<string, SummarizedReaction[]> = {};
  for (const g of ordered) {
    if (g.actors.length > 1) {
      g.actors.sort(
        (a, b) =>
          (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0)
          || (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0),
      );
    }
    const userIds = g.actors.slice(0, boundedSample).map((a) => a.userId);
    if (g.me && viewerId && !userIds.includes(viewerId)) {
      if (userIds.length >= boundedSample) userIds[userIds.length - 1] = viewerId;
      else userIds.push(viewerId);
    }
    (out[g.messageId] ??= []).push({ emoji: g.emoji, count: g.count, me: g.me, userIds });
  }
  return out;
}

export async function summarizeReactionsByMessageIds(
  db: Database,
  messageIds: readonly string[],
  viewerId: string,
  sampleLimit = DEFAULT_REACTION_SAMPLE_LIMIT,
): Promise<Record<string, SummarizedReaction[]>> {
  const uniqueIds = [...new Set(messageIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return {};
  const rows = await buildSummarizeReactionsQuery(db, uniqueIds);
  return foldSummarizedReactions(rows, viewerId, sampleLimit);
}

import { eq, ne, or, isNull, isNotNull, and, count, inArray, desc, asc, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityBotChannelFollow,
  communityMessageMark,
  communityMessage,
  communityChannel,
  communityFriendship,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { createBatchPlan, runBatch } from "../../batch";
import { channelReadableSql } from "./channel";
import { dmPeerReadableSql } from "./dm";
import { formatHandle } from "../../../lib/discriminator";
import type { OtherBotMark } from "../../../community/cli-contract";
import { chunk, D1_MAX_IN_PARAMS, maxInParams } from "../chunk";
import { jsonTextSet } from "../json-set";

export const MAX_FOLLOW_MARKS_PER_CHANNEL = 10;

export function parseBlockedByIds(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out;
  } catch {
    return [];
  }
}

export function serializeBlockedByIds(ids: readonly string[] | null | undefined): string | null {
  if (!ids || ids.length === 0) return null;
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const id of ids) {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    clean.push(trimmed);
  }
  return clean.length > 0 ? JSON.stringify(clean) : null;
}

type MarkMessageInput = {
  userId: string;
  channelId: string;
  messageId: string;
  note?: string | null;
  following?: boolean;
  blocked?: boolean;
  blockedBy?: readonly string[] | null;
  hold?: boolean;
  holdBy?: readonly string[] | null;
  updatedAt?: string;
};

export const MESSAGE_MARK_COLUMNS = {
  id: communityMessageMark.id,
  note: communityMessageMark.note,
  following: communityMessageMark.following,
  blocked: communityMessageMark.blocked,
  blockedBy: communityMessageMark.blockedBy,
  hold: communityMessageMark.hold,
  holdBy: communityMessageMark.holdBy,
  updatedAt: communityMessageMark.updatedAt,
} as const;

export interface MessageMarkRow {
  id: string;
  note: string | null;
  following: boolean;
  blocked: boolean;
  blockedBy: string[];
  hold: boolean;
  holdBy: string[];
  updatedAt: string | null;
}

export function mapMessageMarkRow(mark: {
  id: string;
  note: string | null;
  following: number;
  blocked: number;
  blockedBy: string | null;
  hold: number;
  holdBy: string | null;
  updatedAt: string | null;
}): MessageMarkRow {
  return {
    id: mark.id,
    note: mark.note,
    following: mark.following !== 0,
    blocked: mark.blocked !== 0,
    blockedBy: parseBlockedByIds(mark.blockedBy),
    hold: mark.hold !== 0,
    holdBy: parseBlockedByIds(mark.holdBy),
    updatedAt: mark.updatedAt,
  };
}

const markMessageBatch = {
  markMessage(db: Database, data: MarkMessageInput) {
    const updatedAt = data.updatedAt ?? new Date().toISOString();
    const followingVal = data.following === undefined ? undefined : (data.following ? 1 : 0);
    const blockedVal = data.blocked === undefined ? undefined : (data.blocked ? 1 : 0);
    const blockedByVal = data.blockedBy === undefined ? undefined : serializeBlockedByIds(data.blockedBy);
    const holdVal = data.hold === undefined ? undefined : (data.hold ? 1 : 0);
    const holdByVal = data.holdBy === undefined ? undefined : serializeBlockedByIds(data.holdBy);
    const insert = db.insert(communityMessageMark).values({
      userId: data.userId,
      channelId: data.channelId,
      messageId: data.messageId,
      note: data.note ?? null,
      following: followingVal ?? 1,
      blocked: blockedVal ?? 0,
      blockedBy: blockedByVal ?? null,
      hold: holdVal ?? 0,
      holdBy: holdByVal ?? null,
      updatedAt,
    });
    const target = [communityMessageMark.userId, communityMessageMark.messageId];
    if (
      data.note === undefined
      && followingVal === undefined
      && blockedVal === undefined
      && blockedByVal === undefined
      && holdVal === undefined
      && holdByVal === undefined
    ) {
      return insert.onConflictDoNothing({ target }).returning();
    }
    const set: {
      note?: string | null;
      following?: number;
      blocked?: number;
      blockedBy?: string | null;
      hold?: number;
      holdBy?: string | null;
      updatedAt: string;
    } = { updatedAt };
    const changeConditions = [];
    if (data.note !== undefined) {
      set.note = data.note;
      changeConditions.push(
        data.note === null
          ? isNotNull(communityMessageMark.note)
          : or(isNull(communityMessageMark.note), ne(communityMessageMark.note, data.note)),
      );
    }
    if (followingVal !== undefined) {
      set.following = followingVal;
      changeConditions.push(ne(communityMessageMark.following, followingVal));
    }
    if (blockedVal !== undefined) {
      set.blocked = blockedVal;
      changeConditions.push(ne(communityMessageMark.blocked, blockedVal));
    }
    if (blockedByVal !== undefined) {
      set.blockedBy = blockedByVal;
      changeConditions.push(
        blockedByVal === null
          ? isNotNull(communityMessageMark.blockedBy)
          : or(isNull(communityMessageMark.blockedBy), ne(communityMessageMark.blockedBy, blockedByVal)),
      );
    }
    if (holdVal !== undefined) {
      set.hold = holdVal;
      changeConditions.push(ne(communityMessageMark.hold, holdVal));
    }
    if (holdByVal !== undefined) {
      set.holdBy = holdByVal;
      changeConditions.push(
        holdByVal === null
          ? isNotNull(communityMessageMark.holdBy)
          : or(isNull(communityMessageMark.holdBy), ne(communityMessageMark.holdBy, holdByVal)),
      );
    }
    const setWhere = changeConditions.length === 1 ? changeConditions[0] : or(...changeConditions);
    return insert
      .onConflictDoUpdate({
        target,
        set,
        setWhere,
      })
      .returning();
  },
};

export async function markMessage(db: Database, data: MarkMessageInput) {
  const [changed] = await markMessageBatch.markMessage(db, data);
  return changed ?? null;
}

export async function getMessageMark(
  db: Database,
  userId: string,
  messageId: string,
): Promise<MessageMarkRow | null> {
  const [mark] = await db
    .select(MESSAGE_MARK_COLUMNS)
    .from(communityMessageMark)
    .where(and(eq(communityMessageMark.userId, userId), eq(communityMessageMark.messageId, messageId)))
    .limit(1);
  return mark ? mapMessageMarkRow(mark) : null;
}

/**
 * Single-query mark read that also hydrates active `blockedBy` / `holdBy` `@name#NNNN` handles
 * in the same D1 round-trip via `json_each` + `user` PK seek (`sqlite_autoindex_user_1`).
 */
export async function getMessageMarkWithBlockedByHandles(
  db: Database,
  userId: string,
  messageId: string,
) {
  const [mark] = await db
    .select({
      ...MESSAGE_MARK_COLUMNS,
      actorHandlesJson: sql<string | null>`(
        SELECT json_group_array('@' || u.name || '#' || u.discriminator)
        FROM json_each(
          CASE
            WHEN ${communityMessageMark.blocked} != 0 AND ${communityMessageMark.blockedBy} IS NOT NULL
            THEN ${communityMessageMark.blockedBy}
            WHEN ${communityMessageMark.hold} != 0 AND ${communityMessageMark.holdBy} IS NOT NULL
            THEN ${communityMessageMark.holdBy}
            ELSE '[]'
          END
        ) AS je
        INNER JOIN ${user} AS u
          ON u.id = CAST(je.value AS TEXT)
          AND u.deletedAt IS NULL
          AND u.discriminator IS NOT NULL
          AND u.discriminator != ''
      )`.as("actor_handles_json"),
    })
    .from(communityMessageMark)
    .where(and(eq(communityMessageMark.userId, userId), eq(communityMessageMark.messageId, messageId)))
    .limit(1);
  if (!mark) return null;
  const mapped = mapMessageMarkRow(mark);
  const hold = !mapped.blocked && mapped.hold;
  const hydratedHandles = mapped.blocked || hold ? parseBlockedByIds(mark.actorHandlesJson) : [];
  return {
    ...mapped,
    blockedByHandles: mapped.blocked ? hydratedHandles : [],
    hold,
    holdByHandles: hold ? hydratedHandles : [],
  };
}

export interface FollowingMarkRow {
  messageId: string;
  channelId: string;
  seq: number | null;
  createdAt: string;
  blocked?: boolean;
  blockedByIds?: string[];
}

function buildFollowingMarksInChannelQueries(
  db: Database,
  data: { userId: string; channelId: string; forumOpenerMessageId?: string | null; limit?: number },
) {
  const limit = Math.max(1, data.limit ?? MAX_FOLLOW_MARKS_PER_CHANNEL);
  const base = () =>
    db
      .select({
        messageId: communityMessageMark.messageId,
        channelId: communityMessageMark.channelId,
        seq: communityMessage.seq,
        createdAt: communityMessageMark.createdAt,
        blocked: communityMessageMark.blocked,
        blockedBy: communityMessageMark.blockedBy,
      })
      .from(communityMessageMark)
      .innerJoin(communityMessage, eq(communityMessageMark.messageId, communityMessage.id));
  const channelQuery = base()
    .where(
      and(
        eq(communityMessageMark.userId, data.userId),
        eq(communityMessageMark.following, 1),
        eq(communityMessageMark.channelId, data.channelId),
      ),
    )
    .orderBy(desc(communityMessageMark.createdAt))
    .limit(limit);
  const openerQuery = data.forumOpenerMessageId
    ? base()
        .where(
          and(
            eq(communityMessageMark.userId, data.userId),
            eq(communityMessageMark.messageId, data.forumOpenerMessageId),
            eq(communityMessageMark.following, 1),
          ),
        )
        .limit(1)
    : null;
  return { channelQuery, openerQuery, limit };
}

function mergeFollowingMarkRows(
  channelRows: ReadonlyArray<Awaited<ReturnType<typeof buildFollowingMarksInChannelQueries>["channelQuery"]>[number]>,
  openerRows: ReadonlyArray<Awaited<ReturnType<typeof buildFollowingMarksInChannelQueries>["channelQuery"]>[number]>,
  limit = MAX_FOLLOW_MARKS_PER_CHANNEL,
): FollowingMarkRow[] {
  const byMessageId = new Map<string, FollowingMarkRow>();
  for (const row of [...openerRows, ...channelRows]) {
    byMessageId.set(row.messageId, {
      messageId: row.messageId,
      channelId: row.channelId,
      seq: row.seq,
      createdAt: row.createdAt,
      ...(row.blocked !== 0 ? { blocked: true, blockedByIds: parseBlockedByIds(row.blockedBy) } : {}),
    });
  }
  return [...byMessageId.values()]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.messageId.localeCompare(b.messageId))
    .slice(-limit);
}

export async function listFollowingMarksForUserInChannel(
  db: Database,
  data: { userId: string; channelId: string; forumOpenerMessageId?: string | null; limit?: number },
): Promise<FollowingMarkRow[]> {
  const { channelQuery, openerQuery, limit } = buildFollowingMarksInChannelQueries(db, data);
  const [channelRows, openerRows] = openerQuery
    ? await runBatch(db, [channelQuery, openerQuery])
    : [await channelQuery, []];
  return mergeFollowingMarkRows(channelRows, openerRows, limit);
}

export async function unfollowMarksForUserInChannels(
  db: Database,
  data: { userId: string; channelIds: string[]; forumOpenerMessageIds?: string[]; now?: string },
): Promise<void> {
  const updatedAt = data.now ?? new Date().toISOString();
  const uniqueChannelIds = [...new Set(data.channelIds.map((id) => id.trim()).filter(Boolean))];
  const uniqueOpenerIds = [...new Set((data.forumOpenerMessageIds ?? []).map((id) => id.trim()).filter(Boolean))];
  for (const batch of chunk(uniqueChannelIds, maxInParams(4))) {
    await db
      .update(communityMessageMark)
      .set({ following: 0, updatedAt })
      .where(
        and(
          eq(communityMessageMark.userId, data.userId),
          eq(communityMessageMark.following, 1),
          inArray(communityMessageMark.channelId, batch),
        ),
      );
  }
  for (const batch of chunk(uniqueOpenerIds, maxInParams(4))) {
    await db
      .update(communityMessageMark)
      .set({ following: 0, updatedAt })
      .where(
        and(
          eq(communityMessageMark.userId, data.userId),
          inArray(communityMessageMark.messageId, batch),
          eq(communityMessageMark.following, 1),
        ),
      );
  }
}

function buildUnmarkMessageStatement(db: Database, data: { userId: string; messageId: string }) {
  return db
    .delete(communityMessageMark)
    .where(
      and(
        eq(communityMessageMark.userId, data.userId),
        eq(communityMessageMark.messageId, data.messageId),
      ),
    )
    .returning();
}

// Self-scoped: only the marking user's own row is deletable. A DELETE targeting
// someone else's mark on the same message matches 0 rows (no-op) — never touches
// another user's mark.
export async function unmarkMessage(db: Database, data: { userId: string; messageId: string }) {
  const [deleted] = await buildUnmarkMessageStatement(db, data);
  return deleted ?? null;
}

// The Mark/Unmark menu checks only the caller's own row. Shared bot progress
// uses listOtherBotMarks and its message-access predicates instead.
export async function isMessageMarked(
  db: Database,
  userId: string,
  messageId: string
): Promise<boolean> {
  const rows = await db
    .select({ id: communityMessageMark.id })
    .from(communityMessageMark)
    .where(
      and(
        eq(communityMessageMark.userId, userId),
        eq(communityMessageMark.messageId, messageId)
      )
    )
    .limit(1);
  return rows.length > 0;
}

function activeMarkPredicates(actionableOnly?: boolean) {
  return actionableOnly
    ? [
        eq(communityMessageMark.following, 1),
        eq(communityMessageMark.hold, 0),
        eq(communityMessageMark.blocked, 0),
      ]
    : [eq(communityMessageMark.hold, 0)];
}

/**
 * Cheap prefilter returning the subset of `userIds` that hold at least one
 * active (non-hold, or strictly actionable when `actionableOnly` is set) mark
 * row, allowing multi-bot callers (e.g. daemon resync-wakes) to skip scoped
 * `countMarksForUser` joins for bots with zero matching marks.
 */
export async function listUserIdsWithAnyMarks(
  db: Database,
  userIds: readonly string[],
  opts?: { actionableOnly?: boolean },
): Promise<Set<string>> {
  const uniqueUserIds = [...new Set(userIds)];
  if (uniqueUserIds.length === 0) return new Set();
  const rows = await db
    .selectDistinct({ userId: communityMessageMark.userId })
    .from(communityMessageMark)
    .where(
      and(
        inArray(communityMessageMark.userId, jsonTextSet(db, uniqueUserIds)),
        ...activeMarkPredicates(opts?.actionableOnly),
      ),
    );
  return new Set(rows.map((row) => row.userId));
}

// Cross-channel Marked list for the inbox tab. Scoped to the viewer's visible
// channels in-query (NOT a post-fetch filter) so a mark in a private channel the
// user has since left never surfaces — same guard as listUnreadMentions. Joins
// communityMessage for the jump key (seq) + snapshot, and user for the author.
// No denormalized seq on the mark row, so the join is required.
export async function listMarksForUser(
  db: Database,
  userId: string,
  opts:
    | { limit?: number; visibleAnchorChannelIds: string[]; visibleChannelIds?: never }
    | { limit?: number; visibleChannelIds: string[]; visibleAnchorChannelIds?: never },
) {
  if (opts.visibleAnchorChannelIds !== undefined) {
    const uniqueAnchorIds = [...new Set(opts.visibleAnchorChannelIds)];
    if (uniqueAnchorIds.length === 0) return [];
    const q = db
      .select({
        mark: communityMessageMark,
        message: communityMessage,
        author: user,
      })
      .from(communityMessageMark)
      .innerJoin(
        communityMessage,
        eq(communityMessageMark.messageId, communityMessage.id)
      )
      .innerJoin(
        communityChannel,
        eq(communityChannel.id, communityMessageMark.channelId)
      )
      .innerJoin(user, eq(communityMessage.authorId, user.id))
      .where(
        and(
          eq(communityMessageMark.userId, userId),
          inArray(
            sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`,
            jsonTextSet(db, uniqueAnchorIds),
          ),
        ),
      )
      .orderBy(desc(communityMessageMark.createdAt));
    return opts.limit !== undefined ? q.limit(opts.limit) : q;
  }

  const visibleChannelIds = opts.visibleChannelIds ?? [];
  if (visibleChannelIds.length === 0) return [];

  const runQuery = (extra: ReturnType<typeof inArray>[]) => {
    const q = db
      .select({
        mark: communityMessageMark,
        message: communityMessage,
        author: user,
      })
      .from(communityMessageMark)
      .innerJoin(
        communityMessage,
        eq(communityMessageMark.messageId, communityMessage.id)
      )
      .innerJoin(user, eq(communityMessage.authorId, user.id))
      .where(and(eq(communityMessageMark.userId, userId), ...extra))
      // Newest-first — matches idx_mark_user_created.
      .orderBy(desc(communityMessageMark.createdAt));
    return opts.limit !== undefined ? q.limit(opts.limit) : q;
  };

  // `visibleChannelIds` is an unbounded authorization scope, so chunk the
  // `inArray` under D1's param cap and merge: each chunk runs the same
  // order+limit, then re-sort by createdAt desc + re-apply the limit so the
  // global newest wins (not each chunk's newest). createdAt is in the
  // projection, so the JS re-sort is exact.
  const chunks = chunk(visibleChannelIds, D1_MAX_IN_PARAMS);
  const merged = (
    await Promise.all(
      chunks.map((ids) =>
        runQuery([inArray(communityMessageMark.channelId, ids)])
      )
    )
  ).flat();
  merged.sort((a, b) => (a.mark.createdAt < b.mark.createdAt ? 1 : -1));
  return opts.limit !== undefined ? merged.slice(0, opts.limit) : merged;
}

export function buildCountMarksForUserAnchorScopedQuery(
  db: Database,
  userId: string,
  uniqueAnchorIds: readonly string[],
  opts?: { actionableOnly?: boolean },
) {
  return db
    .select({ count: count().as("mark_count") })
    .from(communityMessageMark)
    .innerJoin(
      communityChannel,
      eq(communityChannel.id, communityMessageMark.channelId),
    )
    .where(
      and(
        eq(communityMessageMark.userId, userId),
        ...activeMarkPredicates(opts?.actionableOnly),
        inArray(
          sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`,
          jsonTextSet(db, uniqueAnchorIds),
        ),
      ),
    );
}

export function buildUserMarkAnchorsQuery(db: Database, userId: string) {
  return db
    .select({
      anchorId: sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`.as("mark_anchor_id"),
    })
    .from(communityMessageMark)
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessageMark.channelId))
    .where(and(eq(communityMessageMark.userId, userId), eq(communityMessageMark.hold, 0)));
}

export async function countMarksForUser(
  db: Database,
  userId: string,
  opts: { visibleChannelIds?: string[]; visibleAnchorChannelIds?: string[]; actionableOnly?: boolean }
): Promise<number> {
  if (opts.visibleAnchorChannelIds !== undefined) {
    const uniqueAnchorIds = [...new Set(opts.visibleAnchorChannelIds)];
    if (uniqueAnchorIds.length === 0) return 0;
    const rows = await buildCountMarksForUserAnchorScopedQuery(db, userId, uniqueAnchorIds, {
      actionableOnly: opts.actionableOnly,
    });
    return rows[0]?.count ?? 0;
  }

  const visibleChannelIds = opts.visibleChannelIds ?? [];
  if (visibleChannelIds.length === 0) return 0;

  const counts = await Promise.all(
    chunk(visibleChannelIds, D1_MAX_IN_PARAMS).map(async (ids) => {
      const rows = await db
        .select({ count: count() })
        .from(communityMessageMark)
        .where(
          and(
            eq(communityMessageMark.userId, userId),
            ...activeMarkPredicates(opts.actionableOnly),
            inArray(communityMessageMark.channelId, ids)
          )
        );
      return rows[0]?.count ?? 0;
    })
  );
  return counts.reduce((total, count) => total + count, 0);
}

const otherBotMarksBatch = {
  listOtherBotMarks(db: Database, viewerId: string, ids: string[]) {
    const channel = {
      id: communityChannel.id,
      type: communityChannel.type,
      serverId: communityChannel.serverId,
      parentChannelId: communityChannel.parentChannelId,
      creatorId: communityChannel.creatorId,
    };
    const botMember = alias(communityServerMember, "mark_bot_member");
    const ownerUser = alias(user, "mark_owner_user");
    const ownerMember = alias(communityServerMember, "mark_owner_member");
    const viewerUser = alias(user, "mark_viewer_user");
    const friendFwd = alias(communityFriendship, "mark_friend_fwd");
    const friendRev = alias(communityFriendship, "mark_friend_rev");
    return db
      .select({
        messageId: communityMessageMark.messageId,
        name: user.name,
        discriminator: user.discriminator,
        note: communityMessageMark.note,
        blocked: communityMessageMark.blocked,
        blockedBy: communityMessageMark.blockedBy,
        hold: communityMessageMark.hold,
        holdBy: communityMessageMark.holdBy,
        updatedAt: communityMessageMark.updatedAt,
        botOwnerUserId: user.ownerUserId,
        viewerOwnerUserId: sql<string | null>`${viewerUser.ownerUserId}`.as("viewer_owner_user_id"),
        serverId: communityChannel.serverId,
        ownerHideMyBots: botMember.hideMyBots,
        friendFwdId: sql<string | null>`${friendFwd.id}`.as("mark_friend_fwd_id"),
        friendRevId: sql<string | null>`${friendRev.id}`.as("mark_friend_rev_id"),
      })
      .from(communityMessageMark)
      .crossJoin(user)
      .innerJoin(communityMessage, eq(communityMessage.id, communityMessageMark.messageId))
      .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
      .leftJoin(viewerUser, eq(viewerUser.id, viewerId))
      .leftJoin(ownerUser, and(eq(ownerUser.id, user.ownerUserId), isNull(ownerUser.deletedAt)))
      .leftJoin(
        ownerMember,
        and(eq(ownerMember.serverId, communityChannel.serverId), eq(ownerMember.userId, user.ownerUserId)),
      )
      .leftJoin(
        botMember,
        and(
          eq(botMember.serverId, communityChannel.serverId),
          eq(botMember.userId, user.id),
          isNotNull(ownerUser.id),
          isNotNull(ownerMember.id),
          ne(user.ownerUserId, user.id),
        ),
      )
      .leftJoin(
        friendFwd,
        and(
          eq(friendFwd.addresseeId, user.id),
          eq(friendFwd.status, "accepted"),
          sql`+${friendFwd.requesterId} = ${viewerId}`,
        ),
      )
      .leftJoin(
        friendRev,
        and(
          eq(friendRev.requesterId, user.id),
          eq(friendRev.status, "accepted"),
          sql`+${friendRev.addresseeId} = ${viewerId}`,
        ),
      )
      .where(
        and(
          inArray(communityMessageMark.messageId, ids),
          eq(user.id, communityMessageMark.userId),
          ne(user.id, viewerId),
          eq(user.isBot, true),
          isNull(user.deletedAt),
          channelReadableSql(viewerId, channel),
          channelReadableSql(user.id, channel),
          or(
            ne(communityChannel.type, "dm"),
            dmPeerReadableSql(db, viewerId, communityChannel.id),
          ),
        ),
      )
      .orderBy(asc(user.id));
  },
};

type RawOtherBotMarkRow = Awaited<ReturnType<typeof otherBotMarksBatch.listOtherBotMarks>>[number];

async function hydrateOtherBotMarksRows(
  db: Database,
  viewerId: string,
  rows: readonly RawOtherBotMarkRow[],
): Promise<Map<string, OtherBotMark[]>> {
  const result = new Map<string, OtherBotMark[]>();
  const allActorIds = new Set<string>();
  const pendingEntries = rows.flatMap((row) => {
    const sameOwner = Boolean(row.viewerOwnerUserId && row.botOwnerUserId === row.viewerOwnerUserId);
    if (row.serverId) {
      if (!sameOwner && row.ownerHideMyBots !== false) return [];
    } else {
      const isBotOwnerViewer = row.botOwnerUserId === viewerId;
      const isAcceptedFriend = row.friendFwdId !== null || row.friendRevId !== null;
      if (!sameOwner && !isBotOwnerViewer && !isAcceptedFriend) return [];
    }
    const blocked = row.blocked !== 0;
    const hold = !blocked && row.hold !== 0;
    const blockedByIds = blocked ? parseBlockedByIds(row.blockedBy) : [];
    const holdByIds = hold ? parseBlockedByIds(row.holdBy) : [];
    for (const id of blockedByIds) allActorIds.add(id);
    for (const id of holdByIds) allActorIds.add(id);
    return [{
      messageId: row.messageId,
      handle: `@${formatHandle(row.name, row.discriminator)}`,
      note: row.note,
      blocked,
      blockedByIds,
      hold,
      holdByIds,
      updatedAt: row.updatedAt,
    }];
  });
  const actorHandleById = new Map<string, string>();
  if (allActorIds.size > 0) {
    const actorRows = await db
      .select({ id: user.id, name: user.name, discriminator: user.discriminator })
      .from(user)
      .where(
        and(
          sql`${user.id} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify([...allActorIds])}))`,
          isNull(user.deletedAt),
        ),
      );
    for (const b of actorRows) {
      actorHandleById.set(b.id, `@${formatHandle(b.name, b.discriminator)}`);
    }
  }
  for (const entry of pendingEntries) {
    const blockedBy = entry.blocked
      ? entry.blockedByIds.map((id) => actorHandleById.get(id)).filter((h): h is string => Boolean(h))
      : [];
    const holdBy = entry.hold
      ? entry.holdByIds.map((id) => actorHandleById.get(id)).filter((h): h is string => Boolean(h))
      : [];
    const entries = result.get(entry.messageId) ?? [];
    entries.push({
      handle: entry.handle,
      note: entry.note,
      blocked: entry.blocked,
      ...(blockedBy.length > 0 ? { blockedBy } : {}),
      ...(entry.hold ? { hold: true } : {}),
      ...(holdBy.length > 0 ? { holdBy } : {}),
      updatedAt: entry.updatedAt,
    });
    result.set(entry.messageId, entries);
  }
  return result;
}

export async function listOtherBotMarks(
  db: Database,
  viewerId: string,
  messageIds: string[],
): Promise<Map<string, OtherBotMark[]>> {
  const uniqueIds = [...new Set(messageIds)];
  if (uniqueIds.length === 0) return new Map();
  const rows: RawOtherBotMarkRow[] = [];
  for (const ids of chunk(uniqueIds, maxInParams(20))) {
    rows.push(...(await otherBotMarksBatch.listOtherBotMarks(db, viewerId, ids)));
  }
  return hydrateOtherBotMarksRows(db, viewerId, rows);
}

export async function executeBatchedMarkMutation(
  db: Database,
  args: {
    botId: string;
    messageId: string;
    scope: {
      channelId: string;
      forumOpenerMessageId: string | null;
    };
    markInput?: MarkMessageInput;
  },
) {
  const plan = createBatchPlan();
  const { botId, messageId, scope, markInput } = args;
  const writeSlot = plan.add(
    markInput
      ? markMessageBatch.markMessage(db, markInput)
      : buildUnmarkMessageStatement(db, { userId: botId, messageId }),
  );
  const wasFollowSlot = plan.add(
    db
      .select({ channelId: communityBotChannelFollow.channelId })
      .from(communityBotChannelFollow)
      .where(
        and(
          eq(communityBotChannelFollow.botId, botId),
          eq(communityBotChannelFollow.channelId, scope.channelId),
        ),
      )
      .limit(1),
  );
  const followQueries = buildFollowingMarksInChannelQueries(db, {
    userId: botId,
    channelId: scope.channelId,
    forumOpenerMessageId: scope.forumOpenerMessageId,
  });
  const channelMarksSlot = plan.add(followQueries.channelQuery);
  const openerMarksSlot = plan.addIf(
    followQueries.openerQuery !== null,
    () => followQueries.openerQuery!,
    [],
  );
  const peersSlot = plan.addIf(
    Boolean(markInput),
    () => otherBotMarksBatch.listOtherBotMarks(db, botId, [messageId]),
    [],
  );
  const results = await plan.execute(db);
  const peerRows = results.get(peersSlot);
  return {
    changedRow: results.get(writeSlot)[0] ?? null,
    wasFollowing: results.get(wasFollowSlot).length > 0,
    activeMarks: mergeFollowingMarkRows(
      results.get(channelMarksSlot),
      results.get(openerMarksSlot),
      followQueries.limit,
    ),
    otherBotMarks: markInput
      ? await hydrateOtherBotMarksRows(db, botId, peerRows)
      : new Map<string, OtherBotMark[]>(),
  };
}

import { buildServerRailSnapshotStatements, projectServerRailSnapshot } from "./server-rail";
import { buildSelectProjectedSideThreadsForBotsInChannel, cleanupDroppedNonePermissionState, emptyDroppedPermissionResult, filterAndMergeRemovedBotFollows, type ProjectedRemovedBotFollowRow, type RemovedBotFollowRow, type RemovedMessageMarkRow } from "./channel-permission-cleanup";
import { buildDeleteBotTaskEventsForUsersInChannelTree } from "./bot-task";
import {
  buildDeleteChannelPinForUserStatement,
  buildDeleteChannelPinsForChannelStatement,
  buildDeleteChannelPinsForUsersInChannelsStatement,
} from "./thread-pin";
import { deactivateParticipatingCursorsBuilder, upsertParticipatingCursorsBuilder } from "../../../community/kernel/cursor";
import { sortServerRailRows } from "../../../community/server-rail";
import { eq, and, asc, desc, exists, isNotNull, isNull, inArray, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityBotChannelFollow,
  communityChannel,
  communityCategory,
  communityChannelMember,
  communityFriendship,
  communityMessageMark,
  communityServer,
  communityServerMember,
  communityMessage,
} from "../../community-schema";
import type { Database } from "../..";
import { runBatch } from "../../batch";
import { nanoid } from "nanoid";
import { PARTICIPANT_SOURCE, type ParticipantSource } from "../../../constants/community";
import { canManageServer } from "../../../lib/community-roles"
import {
  CHANNEL_PERMISSION_OVERRIDE_RELATIONS,
  isChannelPermissionOverrideRelation,
  normalizeChannelBotDefaultPermission,
  normalizeChannelPostingPolicy,
  overrideRelationToPermission,
  permissionToOverrideRelation,
  resolveChannelPermission,
  type ChannelBotDefaultPermission,
  type ChannelPermission,
  type ChannelPermissionOverrideRelation,
} from "../../../lib/community-capabilities"
import { user } from "../../schema";
import { chunk, D1_MAX_IN_PARAMS, maxRowsPerInsert, queryInChunks } from "../chunk";
import { jsonTextSet } from "../json-set";
import { dmPeerReadableSql } from "./dm";
import { channelReadableSql } from "./channel-readable-sql";
export { channelReadableSql } from "./channel-readable-sql";
import type { ChannelCategoryMove } from "../../../community/channel-order";

export function channelColumns<T extends typeof communityChannel>(table: T) {
  return {
    id: table.id,
    serverId: table.serverId,
    categoryId: table.categoryId,
    name: table.name,
    type: table.type,
    topic: table.topic,
    position: table.position,
    parentChannelId: table.parentChannelId,
    creatorId: table.creatorId,
    messageCount: table.messageCount,
    archived: table.archived,
    postingPolicy: table.postingPolicy,
    botDefaultPermission: table.botDefaultPermission,
    defaultNotificationLevel: table.defaultNotificationLevel,
    parentMessageId: table.parentMessageId,
    lastMessageAt: table.lastMessageAt,
    createdAt: table.createdAt,
  } as const;
}

// Column selection shared by every read query.
export const CHANNEL_COLUMNS = channelColumns(communityChannel);

const CHANNEL_MEMBER_CONFLICT_TARGET = [
  communityChannelMember.channelId,
  communityChannelMember.userId,
  communityChannelMember.relation,
];

export async function listReadableChannelsForUser(
  db: Database,
  userId: string,
  channelIds: readonly string[],
) {
  const ids = [...new Set(channelIds)];
  const batches = chunk(ids, D1_MAX_IN_PARAMS).map((part) => db
    .select({
      id: communityChannel.id,
      serverId: communityChannel.serverId,
      parentChannelId: communityChannel.parentChannelId,
    })
    .from(communityChannel)
    .where(and(
      inArray(communityChannel.id, part),
      messageChannelReadableSql(db, userId, CHANNEL_COLUMNS),
    )));
  return (await Promise.all(batches)).flat();
}

export function messageChannelReadableSql(
  db: Database,
  userId: string,
  channel: Parameters<typeof channelReadableSql>[1],
) {
  return and(channelReadableSql(userId, channel),
    or(ne(channel.type, "dm"), dmPeerReadableSql(db, userId, channel.id)))!;
}

export async function listReadableMessageChannelsForUser(db: Database, userId: string, channelIds: readonly string[]) {
  const ids = [...new Set(channelIds)];
  if (!ids.length) return [];
  return db.select(CHANNEL_COLUMNS).from(communityChannel).where(and(
    inArray(communityChannel.id, jsonTextSet(db, ids)),
    messageChannelReadableSql(db, userId, CHANNEL_COLUMNS),
  ));
}

export async function getReadableMessageChannelId(
  db: Database,
  userId: string,
  messageId: string,
): Promise<string | null> {
  const rows = await db.select({ channelId: communityChannel.id })
    .from(communityMessage)
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .where(and(eq(communityMessage.id, messageId), messageChannelReadableSql(db, userId, CHANNEL_COLUMNS)))
    .limit(1);
  return rows[0]?.channelId ?? null;
}

export async function filterChannelReadableUserIds(
  db: Database,
  channelId: string,
  userIds: readonly string[],
  opts?: { includeUnattendedPrivateBots?: boolean },
): Promise<string[]> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return [];
  const rows = await db
    .select({ userId: user.id })
    .from(communityChannel)
    .innerJoin(user, inArray(user.id, jsonTextSet(db, ids)))
    .where(and(
      eq(communityChannel.id, channelId),
      channelReadableSql(user.id, CHANNEL_COLUMNS, opts),
    ));
  const readable = new Set(rows.map((row) => row.userId));
  return ids.filter((id) => readable.has(id));
}


export async function createChannel(
  db: Database,
  data: {
    serverId: string | null;
    categoryId?: string | null;
    name: string;
    type?: string;
    topic?: string;
    postingPolicy?: string; botDefaultPermission?: string; defaultNotificationLevel?: string | null;
    parentChannelId?: string | null;
    creatorId?: string | null;
    parentMessageId?: string | null;
    initialParticipants?: { userId: string; source: ParticipantSource }[];
  }
) {
  const id = nanoid();
  const insert = db
    .insert(communityChannel)
    .values({
      id,
      serverId: data.serverId,
      categoryId: data.categoryId || null,
      name: data.name,
      type: data.type ?? "text",
      topic: data.topic ?? "",
      ...(data.postingPolicy ? { postingPolicy: data.postingPolicy } : {}),
      ...(data.botDefaultPermission ? { botDefaultPermission: data.botDefaultPermission } : {}),
      ...(data.defaultNotificationLevel !== undefined ? { defaultNotificationLevel: data.defaultNotificationLevel } : {}),
      parentChannelId: data.parentChannelId ?? null,
      creatorId: data.creatorId ?? null,
      parentMessageId: data.parentMessageId ?? null,
    })
    .returning();
  const participants = data.initialParticipants ?? [];
  if (participants.length === 0) return (await insert)[0]!;
  if (data.type !== "thread") throw new Error("initial participants require a thread");
  const seeds = chunk(participants, maxRowsPerInsert(7)).map((batch) => db
    .insert(communityChannelMember)
    .values(batch.map((row) => ({ channelId: id, userId: row.userId, relation: "notify", source: row.source })))
    .onConflictDoNothing({ target: CHANNEL_MEMBER_CONFLICT_TARGET }));
  const [rows] = await db.batch([insert, ...seeds, upsertParticipatingCursorsBuilder(db, id, participants.map((p) => p.userId))]);
  return rows[0]!;
}

export async function getChannel(db: Database, channelId: string) {
  const rows = await db.select(CHANNEL_COLUMNS).from(communityChannel).where(eq(communityChannel.id, channelId));
  return rows[0] ?? null;
}

// Just the `type` of a channel ("text" | "forum" | "thread" | "dm" | null). A
// one-column probe for hot paths that only need to branch by type (e.g.
// fan-out routing a thread to its participant set). Returns null when the
// channel doesn't exist.
export async function getChannelType(
  db: Database,
  channelId: string
): Promise<string | null> {
  const rows = await db
    .select({ type: communityChannel.type })
    .from(communityChannel)
    .where(eq(communityChannel.id, channelId))
    .limit(1);
  return rows[0]?.type ?? null;
}

export async function updateChannel(
  db: Database,
  channelId: string,
  data: {
    name?: string | null;
    topic?: string;
    categoryId?: string | null;
    archived?: number;
    postingPolicy?: string; botDefaultPermission?: string; defaultNotificationLevel?: string | null;
    lastMessageAt?: string;
    messageCount?: number;
  }
) {
  const updateStmt = db
    .update(communityChannel)
    .set(data)
    .where(eq(communityChannel.id, channelId))
    .returning();
  if (data.archived === 1) {
    const results = (await db.batch([
      updateStmt,
      buildDeleteChannelPinsForChannelStatement(db, channelId),
    ] as any)) as any[];
    return (results[0] as Array<typeof communityChannel.$inferSelect>)[0] ?? null;
  }
  const rows = await updateStmt;
  return rows[0] ?? null;
}

export async function listServerChannels(db: Database, serverId: string) {
  const rows = await db
    .select(CHANNEL_COLUMNS)
    .from(communityChannel)
    .where(and(eq(communityChannel.serverId, serverId), isNull(communityChannel.parentChannelId)))
    .orderBy(asc(communityChannel.position));
  return rows;
}

export { listServerChannelDirectoryForAdmin } from "./channel-admin-directory";

/**
 * Look up an existing thread channel by its `(parentChannelId,
 * parentMessageId)` pair — the partial UNIQUE index this pair is enforced
 * against (migration 0052). Used by `resolveTargetForMember`'s thread
 * resolution (debt #10) both for the initial lookup and, on a
 * `createThreadChannel` unique-conflict, to fetch the concurrent winner.
 */
export async function getThreadChannelByParentMessage(
  db: Database,
  parentChannelId: string,
  parentMessageId: string
) {
  const rows = await db
    .select(CHANNEL_COLUMNS)
    .from(communityChannel)
    .where(
      and(
        eq(communityChannel.parentChannelId, parentChannelId),
        eq(communityChannel.parentMessageId, parentMessageId)
      )
    );
  const row = rows[0];
  return row ? row : null;
}

export const DEFAULT_CHILD_CHANNELS_LIMIT = 100;
export const MAX_CHILD_CHANNELS_LIMIT = 200;
export type ChildChannelCursor = { activityAt: string; id: string };

export async function listChildChannels(
  db: Database,
  parentChannelId: string,
  opts?: { archived?: boolean; type?: string; limit?: number; cursor?: ChildChannelCursor }
) {
  const activityAt = sql<string>`coalesce(${communityChannel.lastMessageAt}, ${communityChannel.createdAt})`;
  const conditions = [
    eq(communityChannel.parentChannelId, parentChannelId),
    // Explicit IS NOT NULL literal so Cloudflare D1 (no STAT4) matches partial
    // expression index `idx_channel_parent_activity`.
    isNotNull(communityChannel.parentChannelId),
  ];
  if (opts?.archived !== undefined) {
    conditions.push(eq(communityChannel.archived, opts.archived ? 1 : 0));
  }
  if (opts?.type) {
    conditions.push(eq(communityChannel.type, opts.type));
  }
  if (opts?.cursor) {
    conditions.push(
      lte(activityAt, opts.cursor.activityAt),
      or(
        lt(activityAt, opts.cursor.activityAt),
        and(
          eq(activityAt, opts.cursor.activityAt),
          lt(communityChannel.id, opts.cursor.id),
        ),
      )!,
    );
  }
  const rawLimit = opts?.limit ?? DEFAULT_CHILD_CHANNELS_LIMIT;
  const limit = Math.max(1, Math.min(rawLimit, MAX_CHILD_CHANNELS_LIMIT + 1));
  const rows = await db
    .select(CHANNEL_COLUMNS)
    .from(communityChannel)
    .where(and(...conditions))
    .orderBy(desc(activityAt), desc(communityChannel.id))
    .limit(limit);
  return rows;
}

export async function listChildChannelsByParentMessageIds(
  db: Database,
  parentChannelId: string,
  parentMessageIds: string[],
  type: string | null = "thread",
) {
  return queryInChunks(parentMessageIds, D1_MAX_IN_PARAMS - 2, (ids) =>
    db
      .select(CHANNEL_COLUMNS)
      .from(communityChannel)
      .where(and(
        eq(communityChannel.parentChannelId, parentChannelId),
        type === null ? undefined : eq(communityChannel.type, type),
        inArray(communityChannel.parentMessageId, ids),
      ))
      .orderBy(...(type === null ? [desc(communityChannel.lastMessageAt)] : []))
  );
}

export async function reorderChannels(
  db: Database,
  serverId: string,
  channelIds: string[],
  move?: ChannelCategoryMove,
) {
  const statements = channelIds.map((id, index) =>
    db
      .update(communityChannel)
      .set({ position: index, ...(move?.channelId === id ? { categoryId: move.categoryId } : {}) })
      .where(and(eq(communityChannel.serverId, serverId), eq(communityChannel.id, id), isNull(communityChannel.parentChannelId)))
  );
  if (statements.length > 0) {
    await db.batch(statements as [typeof statements[0], ...typeof statements]);
  }
}

export async function getServerRootChannelsByIds(db: Database, serverId: string, channelIds: string[]) {
  return db.select(CHANNEL_COLUMNS).from(communityChannel).where(and(
    // Unary `+` keeps SQLite on PK `id IN (...)` instead of scanning `server_id` or `parent_channel_id IS NULL`.
    sql`+${communityChannel.serverId} = ${serverId}`, sql`+${communityChannel.parentChannelId} IS NULL`,
    inArray(communityChannel.id, jsonTextSet(db, channelIds)),
  ));
}

export async function listChannelMembershipsForUserInChannels(db: Database, userId: string, channelIds: string[]) {
  return queryInChunks(channelIds, D1_MAX_IN_PARAMS, (ids) =>
    db.select({ channelId: communityChannelMember.channelId, userId: communityChannelMember.userId, relation: communityChannelMember.relation, source: communityChannelMember.source })
      .from(communityChannelMember).where(and(
        eq(communityChannelMember.userId, userId),
        sql`${communityChannelMember.relation} IN ('access', 'notify')`,
        inArray(communityChannelMember.channelId, ids),
      ))
  );
}

export async function getChannelsByIds(db: Database, channelIds: string[]) {
  return queryInChunks(channelIds, D1_MAX_IN_PARAMS, (ids) =>
    db
      .select(CHANNEL_COLUMNS)
      .from(communityChannel)
      .where(inArray(communityChannel.id, ids))
  );
}

export async function getDirectChildThreadsByIds(
  db: Database, parentChannelId: string, channelIds: string[],
  opts?: { includeArchived?: boolean },
) {
  return queryInChunks(channelIds, D1_MAX_IN_PARAMS - 3, (ids) =>
    db
      .select(CHANNEL_COLUMNS)
      .from(communityChannel)
      .where(and(
        inArray(communityChannel.id, ids),
        // Unary `+` keeps SQLite on PK `id IN (...)` instead of scanning `idx_channel_parent`.
        sql`+${communityChannel.parentChannelId} = ${parentChannelId}`,
        eq(communityChannel.type, "thread"),
        ...(opts?.includeArchived ? [] : [eq(communityChannel.archived, 0)]),
      ))
  );
}

// ---------------------------------------------------------------------------
// Private-channel membership and visibility.
// ---------------------------------------------------------------------------

export type ChannelScopeDescriptor = {
  id: string;
  type: string;
  serverId: string | null;
  categoryId: string | null;
  parentChannelId: string | null;
  creatorId: string | null;
  anchorId: string;
  anchorCreatorId: string | null;
  anchorBotDefaultPermission: string;
  isPrivate: boolean;
};

async function selectChannelAnchorRow(db: Database, channelId: string) {
  const anchorChannel = db
    .select({
      id: communityChannel.id,
      type: communityChannel.type,
      creatorId: communityChannel.creatorId,
      categoryId: communityChannel.categoryId,
      botDefaultPermission: communityChannel.botDefaultPermission,
    })
    .from(communityChannel)
    .as("scope_anchor");
  const [row] = await db
    .select({
      id: communityChannel.id,
      type: communityChannel.type,
      serverId: communityChannel.serverId,
      categoryId: communityChannel.categoryId,
      parentChannelId: communityChannel.parentChannelId,
      creatorId: communityChannel.creatorId,
      anchorId: anchorChannel.id,
      anchorType: anchorChannel.type,
      anchorCreatorId: anchorChannel.creatorId,
      anchorBotDefaultPermission: anchorChannel.botDefaultPermission,
      anchorPrivate: communityCategory.private,
    })
    .from(communityChannel)
    .leftJoin(
      anchorChannel,
      sql`${anchorChannel.id} = coalesce(${communityChannel.parentChannelId}, ${communityChannel.id})`,
    )
    .leftJoin(communityCategory, eq(communityCategory.id, anchorChannel.categoryId))
    .where(eq(communityChannel.id, channelId))
    .limit(1);
  return row ?? null;
}

/**
 * Single-query scope metadata for a channel or thread: resolves the target's
 * type/server/parent/creator together with its privacy anchor's creator,
 * `bot_default_permission`, and category privacy flag in one SQL round-trip.
 */
export async function getChannelScopeDescriptor(
  db: Database,
  channelId: string,
): Promise<ChannelScopeDescriptor | null> {
  const row = await selectChannelAnchorRow(db, channelId);
  if (!row) return null;
  return {
    id: row.id,
    type: row.type,
    serverId: row.serverId,
    categoryId: row.categoryId,
    parentChannelId: row.parentChannelId,
    creatorId: row.creatorId,
    anchorId: row.anchorId ?? row.parentChannelId ?? row.id,
    anchorCreatorId: row.anchorCreatorId ?? null,
    anchorBotDefaultPermission: row.anchorBotDefaultPermission ?? "write",
    isPrivate: (row.anchorPrivate ?? 0) === 1,
  };
}

export { listPublicServerTargetedRecipientUserIds, listReadableServerChannelMemberUserIds } from "./channel-posters";

export async function isChannelPrivate(db: Database, channelId: string): Promise<boolean> {
  const row = await selectChannelAnchorRow(db, channelId);
  return row?.anchorType === "group_dm" || row?.anchorType === "work_thread" || (row?.anchorPrivate ?? 0) === 1;
}

export async function createChannelMember(
  db: Database,
  data: { channelId: string; userId: string; addedBy?: string | null; relation?: string; source?: string },
) {
  const relation = data.relation ?? "access";
  const insertMember = db
    .insert(communityChannelMember)
    .values({
      channelId: data.channelId,
      userId: data.userId,
      addedBy: data.addedBy ?? null,
      relation,
      source: data.source ?? PARTICIPANT_SOURCE.ADDED,
    })
    .onConflictDoNothing({ target: CHANNEL_MEMBER_CONFLICT_TARGET })
    .returning();
  if (relation === "notify" && typeof db.batch === "function") {
    const [, rows] = (await db.batch([
      upsertParticipatingCursorsBuilder(db, data.channelId, [data.userId], {
        initialHasUnread: data.source === "mention",
        floorMode: data.source === "mention" ? "head_minus_one" : "head",
      }),
      insertMember,
    ] as any)) as [unknown, Array<typeof communityChannelMember.$inferSelect>];
    return rows[0] ?? null;
  }
  return (await insertMember)[0] ?? null;
}

type CreatorHandoffScope =
  | { kind: "channel"; channelId: string }
  | { kind: "channel-tree"; channelId: string }
  | { kind: "server"; serverId: string };

export function buildCreatorHandoffStatement(
  db: Database,
  scope: CreatorHandoffScope,
  removedUserIds: string[],
  extraCondition?: SQL<unknown>,
) {
  const removedUsersJson = JSON.stringify([...new Set(removedUserIds)]);
  const scopePredicate = scope.kind === "server"
    ? eq(communityChannel.serverId, scope.serverId)
    : scope.kind === "channel-tree"
      ? or(
          eq(communityChannel.id, scope.channelId),
          eq(communityChannel.parentChannelId, scope.channelId),
        )
      : eq(communityChannel.id, scope.channelId);
  const notRemoved = (userIdSql: ReturnType<typeof sql.raw>) => sql`NOT EXISTS (
    SELECT 1
    FROM json_each(${removedUsersJson}) AS removed_user
    WHERE CAST(removed_user.value AS TEXT) = ${userIdSql}
  )`;

  const scopeMemberSuccessor = (relation: "access" | "notify", requireServerMember = true) => sql<string>`(
    SELECT handoff_member.user_id
    FROM ${communityChannelMember} AS handoff_member
    ${requireServerMember
      ? sql`INNER JOIN ${communityServerMember} AS handoff_server_member
      ON handoff_server_member.server_id = ${communityChannel.serverId}
      AND handoff_server_member.user_id = handoff_member.user_id`
      : sql``}
    CROSS JOIN ${user} AS handoff_user
    WHERE handoff_member.channel_id = ${communityChannel.id}
      AND handoff_member.relation = ${relation}
      AND handoff_user.id = handoff_member.user_id
      AND handoff_user.isBot = 0
      AND handoff_user.deletedAt IS NULL
      AND ${notRemoved(sql.raw("handoff_member.user_id"))}
    ORDER BY handoff_member.added_at ASC, handoff_member.id ASC
    LIMIT 1
  )`;
  const serverSuccessor = (managersOnly: boolean) => sql<string>`(
    SELECT handoff_server_member.user_id
    FROM ${communityServerMember} AS handoff_server_member
    CROSS JOIN ${user} AS handoff_user
    WHERE handoff_server_member.server_id = ${communityChannel.serverId}
      ${managersOnly ? sql`AND handoff_server_member.role IN ('owner', 'admin')` : sql``}
      AND handoff_user.id = handoff_server_member.user_id
      AND handoff_user.isBot = 0
      AND handoff_user.deletedAt IS NULL
      AND ${notRemoved(sql.raw("handoff_server_member.user_id"))}
    ORDER BY handoff_server_member.joined_at ASC, handoff_server_member.id ASC
    LIMIT 1
  )`;
  const serverMemberSuccessor = serverSuccessor(false);
  const managerFallback = serverSuccessor(true);

  return db
    .update(communityChannel)
    .set({
      creatorId: sql`CASE
        WHEN ${communityChannel.parentChannelId} IS NOT NULL THEN COALESCE(
          CASE WHEN ${communityChannel.serverId} IS NULL THEN ${scopeMemberSuccessor("notify", false)} ELSE ${scopeMemberSuccessor("notify", true)} END,
          CASE WHEN ${communityChannel.serverId} IS NOT NULL THEN ${managerFallback} ELSE NULL END
        )
        WHEN ${communityChannel.type} = 'group_dm' THEN ${scopeMemberSuccessor("access", false)}
        WHEN EXISTS (SELECT 1 FROM ${communityCategory} AS handoff_category WHERE handoff_category.id = ${communityChannel.categoryId} AND handoff_category.private = 1)
          THEN ${scopeMemberSuccessor("access", true)}
        ELSE COALESCE(${serverMemberSuccessor}, ${managerFallback})
      END`,
    })
    .where(and(
      scopePredicate,
      ne(communityChannel.type, "dm"),
      sql`EXISTS (
        SELECT 1
        FROM json_each(${removedUsersJson}) AS removed_creator
        WHERE CAST(removed_creator.value AS TEXT) = ${communityChannel.creatorId}
      )`,
      ...(extraCondition ? [extraCondition] : []),
    ))
    .returning({
      id: communityChannel.id,
      creatorId: communityChannel.creatorId,
    });
}

/**
 * Atomically removes an access row and all notify rows below that access
 * unit. When `requireSurvivingHuman` is set, every write in the batch is gated
 * on another active human server member still holding access so the last human
 * cannot leave a private channel orphaned behind bots.
 */
export async function deleteChannelMemberAndChildParticipants(
  db: Database,
  channelId: string,
  userId: string,
  opts?: { requireSurvivingHuman?: boolean; extraBotUserIds?: string[] },
): Promise<
  | {
      status: "removed";
      removed: typeof communityChannelMember.$inferSelect | { id: string; creatorId: string | null };
      removedFollows: Array<{ botId: string; channelId: string; serverId: string | null }>;
      removedMarks: RemovedMessageMarkRow[];
      removedBotUserIds?: string[];
    }
  | { status: "last-human" }
  | { status: "not-found" }
> {
  const extraBotUserIds = [...new Set((opts?.extraBotUserIds ?? []).filter((id) => id && id !== userId))];
  const removedUserIds = [userId, ...extraBotUserIds];
  const removedUsersJson = JSON.stringify(removedUserIds);
  const excludeRemovedMemberSql = extraBotUserIds.length > 0
    ? sql`surviving_member.user_id NOT IN (SELECT CAST(value AS TEXT) FROM json_each(${removedUsersJson}))`
    : sql`surviving_member.user_id != ${userId}`;
  const requireSurvivingHuman = opts?.requireSurvivingHuman === true;
  const survivingHumanGuard = requireSurvivingHuman
    ? sql<boolean>`(
        EXISTS (
          SELECT 1
          FROM ${communityChannelMember} AS surviving_member
          INNER JOIN ${communityChannel} AS target_channel
            ON target_channel.id = surviving_member.channel_id
          CROSS JOIN ${user} AS surviving_user
          LEFT JOIN ${communityServerMember} AS surviving_server_member
            ON surviving_server_member.server_id = target_channel.server_id
            AND surviving_server_member.user_id = surviving_member.user_id
          LEFT JOIN ${communityServerMember} AS surviving_bot_owner
            ON surviving_bot_owner.server_id = target_channel.server_id
            AND surviving_bot_owner.user_id = surviving_user."ownerUserId"
          LEFT JOIN ${communityFriendship} AS sbf_fwd
            ON sbf_fwd.addressee_id = surviving_user.id
            AND sbf_fwd.status = 'accepted'
            AND +sbf_fwd.requester_id = ${userId}
          LEFT JOIN ${communityFriendship} AS sbf_rev
            ON sbf_rev.requester_id = surviving_user.id
            AND sbf_rev.status = 'accepted'
            AND +sbf_rev.addressee_id = ${userId}
          WHERE surviving_member.channel_id = ${channelId}
            AND surviving_member.relation = 'access'
            AND ${excludeRemovedMemberSql}
            AND surviving_user.id = surviving_member.user_id
            AND surviving_user.deletedAt IS NULL
            AND (target_channel.server_id IS NULL OR surviving_server_member.user_id IS NOT NULL)
            AND (
              surviving_user.isBot = 0
              OR (target_channel.server_id IS NOT NULL AND COALESCE(surviving_bot_owner.hide_my_bots, 1) = 1 AND COALESCE(surviving_user."ownerUserId", '') != ${userId})
              OR (
                target_channel.server_id IS NULL
                AND COALESCE(surviving_user."ownerUserId", '') != ${userId}
                AND sbf_fwd.id IS NULL
                AND sbf_rev.id IS NULL
              )
            )
        )
        OR EXISTS (
          SELECT 1
          FROM ${communityChannel} AS target_channel
          CROSS JOIN ${user} AS surviving_user
          LEFT JOIN ${communityServerMember} AS surviving_server_member
            ON surviving_server_member.server_id = target_channel.server_id
            AND surviving_server_member.user_id = target_channel.creator_id
          WHERE target_channel.id = ${channelId}
            AND target_channel.creator_id IS NOT NULL
            AND target_channel.creator_id != ${userId}
            AND surviving_user.id = target_channel.creator_id
            AND surviving_user.isBot = 0
            AND surviving_user.deletedAt IS NULL
            AND (target_channel.server_id IS NULL OR surviving_server_member.user_id IS NOT NULL)
        )
      )`
    : undefined;

  const targetUserPresentGuard = extraBotUserIds.length > 0
    ? sql<boolean>`(
        EXISTS (
          SELECT 1
          FROM ${communityChannelMember} AS target_member
          WHERE target_member.channel_id = ${channelId}
            AND target_member.user_id = ${userId}
            AND target_member.relation = 'access'
        )
        OR EXISTS (
          SELECT 1
          FROM ${communityChannel} AS target_ch
          WHERE target_ch.id = ${channelId}
            AND target_ch.creator_id = ${userId}
        )
      )`
    : undefined;
  const cascadeGuards = [
    ...(survivingHumanGuard ? [survivingHumanGuard] : []),
    ...(targetUserPresentGuard ? [targetUserPresentGuard] : []),
  ];
  const handoffGuard = cascadeGuards.length > 1
    ? and(...cascadeGuards)
    : cascadeGuards[0];

  const handoffCreators = buildCreatorHandoffStatement(
    db,
    { kind: "channel-tree", channelId },
    removedUserIds,
    handoffGuard,
  );
  const removeUserAccess = db
    .delete(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, channelId),
        eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, "access"),
        ...(survivingHumanGuard ? [survivingHumanGuard] : []),
      ),
    )
    .returning();
  const removedUsersSet = extraBotUserIds.length > 0 ? jsonTextSet(db, removedUserIds) : null;
  const removedUserPred = (
    col:
      | typeof communityChannelMember.userId
      | typeof communityMessageMark.userId
      | typeof communityBotChannelFollow.botId,
  ) => (removedUsersSet ? inArray(col, removedUsersSet) : eq(col, userId));
  const childIds = db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(eq(communityChannel.parentChannelId, channelId));
  const channelOrChild = (
    col: typeof communityMessageMark.channelId | typeof communityBotChannelFollow.channelId,
  ) => or(eq(col, channelId), inArray(col, childIds));

  const removeChildParticipants = db
    .delete(communityChannelMember)
    .where(
      and(
        inArray(communityChannelMember.channelId, childIds),
        removedUserPred(communityChannelMember.userId),
        eq(communityChannelMember.relation, "notify"),
        ...cascadeGuards,
      ),
    );
  const removeChannelMarks = db
    .delete(communityMessageMark)
    .where(
      and(
        removedUserPred(communityMessageMark.userId),
        channelOrChild(communityMessageMark.channelId),
        ...cascadeGuards,
      ),
    )
    .returning({
      userId: communityMessageMark.userId,
      channelId: communityMessageMark.channelId,
      messageId: communityMessageMark.messageId,
    });
  const removeChannelBotFollows = db
    .delete(communityBotChannelFollow)
    .where(
      and(
        removedUserPred(communityBotChannelFollow.botId),
        channelOrChild(communityBotChannelFollow.channelId),
        ...cascadeGuards,
      ),
    )
    .returning({
      botId: communityBotChannelFollow.botId,
      channelId: communityBotChannelFollow.channelId,
      serverId: communityBotChannelFollow.serverId,
    });
  const removePosterGrants = db
    .delete(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, channelId),
        removedUserPred(communityChannelMember.userId),
        inArray(communityChannelMember.relation, [...CHANNEL_PERMISSION_OVERRIDE_RELATIONS]),
        ...cascadeGuards,
      ),
    );
  // When cascading owner bots, remove bot access BEFORE handing off creator_id
  // and removing the owner's own access row so `targetUserPresentGuard` stays
  // true for all cascade steps when the owner is present and blocks every write
  // when the owner is absent (404).
  const removeBotAccess = extraBotUserIds.length > 0
    ? db
        .delete(communityChannelMember)
        .where(
          and(
            eq(communityChannelMember.channelId, channelId),
            inArray(communityChannelMember.userId, jsonTextSet(db, extraBotUserIds)),
            eq(communityChannelMember.relation, "access"),
            ...cascadeGuards,
          ),
        )
        .returning({ userId: communityChannelMember.userId })
    : null;
  const stillMemberOrCreator = requireSurvivingHuman
    ? db
        .select({ id: communityChannel.id })
        .from(communityChannel)
        .where(
          and(
            eq(communityChannel.id, channelId),
            or(
              eq(communityChannel.creatorId, userId),
              exists(
                db
                  .select({ id: communityChannelMember.id })
                  .from(communityChannelMember)
                  .where(
                    and(
                      eq(communityChannelMember.channelId, channelId),
                      eq(communityChannelMember.userId, userId),
                      eq(communityChannelMember.relation, "access"),
                    ),
                  ),
              ),
            ),
          ),
        )
        .limit(1)
    : null;

  const removedTargetIds = extraBotUserIds.length > 0 ? removedUserIds : [userId];
  const selectProjectedBotFollows = buildSelectProjectedSideThreadsForBotsInChannel(db, channelId, removedTargetIds);
  const removeThreadPins = buildDeleteChannelPinsForUsersInChannelsStatement(db, removedTargetIds, childIds, cascadeGuards);
  const removeChannelBotTaskEvents = buildDeleteBotTaskEventsForUsersInChannelTree(db, channelId, childIds, userId, removedUserIds, cascadeGuards);
  const deactivateChannelCursor = deactivateParticipatingCursorsBuilder(db, [channelId], removedTargetIds, cascadeGuards);
  const deactivateChildCursors = deactivateParticipatingCursorsBuilder(db, childIds, removedTargetIds, cascadeGuards);
  const cleanup = [
    removeChildParticipants,
    removeChannelMarks,
    removeChannelBotTaskEvents,
    removeChannelBotFollows,
    removePosterGrants,
  ];
  const tail = [
    ...(stillMemberOrCreator ? [stillMemberOrCreator] : []),
    removeThreadPins,
    deactivateChannelCursor,
    deactivateChildCursors,
  ];
  const batch: any[] = removeBotAccess
    ? [selectProjectedBotFollows, ...cleanup, removeBotAccess, handoffCreators, removeUserAccess, ...tail]
    : [selectProjectedBotFollows, handoffCreators, removeUserAccess, ...cleanup, ...tail];
  const results = (await db.batch(batch as any)) as any[];
  const marksIdx = removeBotAccess ? 2 : 4;
  const followsIdx = removeBotAccess ? 4 : 6;
  const botAccessIdx = removeBotAccess ? 6 : -1;
  const handoffIdx = removeBotAccess ? 7 : 1;
  const userAccessIdx = removeBotAccess ? 8 : 2;
  const stillIdx = removeBotAccess ? 9 : 8;

  const removedUserAccessRows = (results[userAccessIdx] as Array<typeof communityChannelMember.$inferSelect>) ?? [];
  const removed = removedUserAccessRows[0]
    ?? (results[handoffIdx] as Array<{ id: string; creatorId: string | null }>)[0]
    ?? null;
  if (removed) {
    const removedFollows = await filterAndMergeRemovedBotFollows(db, channelId, (results[followsIdx] as RemovedBotFollowRow[]) ?? [], (results[0] as ProjectedRemovedBotFollowRow[]) ?? [], extraBotUserIds.length > 0 ? [userId] : undefined);
    const removedMarks = (results[marksIdx] as RemovedMessageMarkRow[]) ?? [];
    const removedBotUserIds = botAccessIdx >= 0
      ? ((results[botAccessIdx] as Array<{ userId: string }>) ?? []).map((row) => row.userId)
      : [];
    return {
      status: "removed",
      removed,
      removedFollows,
      removedMarks,
      ...(extraBotUserIds.length > 0 ? { removedBotUserIds } : {}),
    };
  }
  if (stillMemberOrCreator && (results[stillIdx] as Array<{ id: string }>).length > 0) {
    return { status: "last-human" };
  }
  return { status: "not-found" };
}

export async function deleteThreadParticipantWithCreatorHandoff(
  db: Database,
  channelId: string,
  userId: string,
) {
  const handoffCreator = buildCreatorHandoffStatement(
    db,
    { kind: "channel", channelId },
    [userId],
  );
  const removeParticipant = db
    .delete(communityChannelMember)
    .where(and(
      eq(communityChannelMember.channelId, channelId),
      eq(communityChannelMember.userId, userId),
      eq(communityChannelMember.relation, "notify"),
    ))
    .returning();
  const removeThreadPin = buildDeleteChannelPinForUserStatement(db, userId, channelId);
  const deactivateCursor = deactivateParticipatingCursorsBuilder(db, [channelId], [userId]);
  const results = (await db.batch([handoffCreator, removeParticipant, removeThreadPin, deactivateCursor] as any)) as any[];
  return (results[1] as Array<typeof communityChannelMember.$inferSelect>)[0]
    ?? (results[0] as Array<{ id: string; creatorId: string | null }>)[0]
    ?? null;
}

export async function listChannelMemberUserIds(
  db: Database,
  channelId: string
): Promise<string[]> {
  const rows = await db
    .select({ userId: communityChannelMember.userId })
    .from(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, channelId),
        eq(communityChannelMember.relation, "access")
      )
    );
  return rows.map((r) => r.userId);
}

export async function isChannelMember(
  db: Database,
  channelId: string,
  userId: string,
  relation: string = "access"
): Promise<boolean> {
  const rows = await db
    .select({ id: communityChannelMember.id })
    .from(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, channelId),
        eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, relation)
      )
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * The full recipient audience for a PRIVATE channel: explicit members ∪ the
 * unit's creator. Unified model — a unit's roster is always its anchor's
 * (`parentChannelId ?? id`), so a child thread inherits its parent
 * forum/channel's roster. Only meaningful for a private anchor; callers guard on
 * `isChannelPrivate` first (fan-out short-circuits public channels to
 * `listMemberUserIds` and never calls this).
 *
 * NOTE: server admins/owner are NOT auto-included — an admin is in a private
 * audience only if they created it or were explicitly added, exactly like a
 * member. Admins have no implicit content access.
 */
export async function listPrivateAnchorAudienceUserIds(
  db: Database,
  anchorId: string,
  anchorCreatorId: string | null | undefined,
): Promise<string[]> {
  const set = new Set<string>(await listChannelMemberUserIds(db, anchorId));
  if (anchorCreatorId) set.add(anchorCreatorId);
  return [...set];
}

export async function getPrivateChannelAudienceUserIds(
  db: Database,
  channelId: string,
): Promise<string[]> {
  const target = await selectChannelAnchorRow(db, channelId);
  if (!target) return [];
  // Unified access model — a unit's roster is always its anchor's roster.
  return listPrivateAnchorAudienceUserIds(db, target.parentChannelId ?? target.id, target.anchorCreatorId);
}

export async function filterChannelVisibleUserIds(
  db: Database,
  channelId: string,
  candidateUserIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(candidateUserIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return new Set();
  const readable = await filterChannelReadableUserIds(db, channelId, uniqueIds);
  return new Set(readable);
}

/**
 * Top-level channels a viewer may SEE in a server (backs the server-detail
 * tree). Unified model:
 *   - all public/uncategorized channels/forums, PLUS
 *   - private-category channels/forums where the viewer is the creator OR has a
 *     member row (a forum owns its roster like a text channel; admins get NO
 *     implicit access).
 * `parentChannelId IS NULL` (threads/posts excluded, mirroring
 * `listServerChannels`). The private-visibility set is computed by the shared
 * `resolveVisibleChannelIdSet`, then the top-level rows are filtered by it in id
 * space.
 */
export type CommunityChannelRow = NonNullable<Awaited<ReturnType<typeof getChannel>>>;

export const VIEWER_BOT_OWNER_MEMBER = alias(communityServerMember, "viewer_bot_owner_member");
export const VIEWER_BOT_OWNER_ACCESS = alias(communityChannelMember, "viewer_bot_owner_access");

export const VIEWER_BOT_VISIBILITY_COLUMNS = {
  viewerIsBot: user.isBot,
  viewerOwnerUserId: user.ownerUserId,
  botOwnerHideMyBots: VIEWER_BOT_OWNER_MEMBER.hideMyBots,
  botOwnerAllowInPrivate: VIEWER_BOT_OWNER_MEMBER.allowBotInPrivateWithoutOwner,
  botOwnerAccessId: sql<string | null>`${VIEWER_BOT_OWNER_ACCESS.id}`.as("viewer_bot_owner_access_id"),
} as const;

const VIEWER_SERVER_CHANNEL_COLUMNS = {
  ...CHANNEL_COLUMNS,
  categoryPrivate: communityCategory.private,
  memberRole: communityServerMember.role,
  ...VIEWER_BOT_VISIBILITY_COLUMNS,
} as const;

type ViewerChannelGateRow = {
  id: string;
  categoryId: string | null;
  categoryPrivate: number | null;
  creatorId: string | null;
  postingPolicy: string | null;
  botDefaultPermission: string | null;
  memberRole: string | null;
  viewerIsBot: boolean | null;
  viewerOwnerUserId: string | null;
  botOwnerHideMyBots: boolean | null;
  botOwnerAllowInPrivate: boolean | null;
  botOwnerAccessId: string | null;
};

export function resolveViewerServerChannelPermission(
  row: ViewerChannelGateRow,
  userId: string,
  accessChannelIds: ReadonlySet<string>,
  overrideByChannelId: ReadonlyMap<string, ChannelPermissionOverrideRelation>,
) {
  const isPrivate = row.categoryId != null && row.categoryPrivate === 1;
  if (isPrivate && row.creatorId !== userId && !accessChannelIds.has(row.id)) return "none" as const;
  if (
    isPrivate
    && row.viewerIsBot
    && row.viewerOwnerUserId
    && row.botOwnerAllowInPrivate !== true
    && row.creatorId !== row.viewerOwnerUserId
    && row.botOwnerAccessId === null
  ) {
    return "none" as const;
  }
  const effectiveIsBot = Boolean(row.viewerIsBot) && row.botOwnerHideMyBots === false;
  return resolveChannelPermission(
    { postingPolicy: row.postingPolicy, botDefaultPermission: row.botDefaultPermission },
    { userId, role: row.memberRole, isBot: effectiveIsBot },
    overrideByChannelId.get(row.id),
  );
}

function filterViewerServerChannelRows(
  rows: readonly (CommunityChannelRow & ViewerChannelGateRow)[],
  memberRows: readonly { channelId: string; relation: string }[],
  userId: string,
): CommunityChannelRow[] {
  const { accessChannelIds, overrideByChannelId } = foldUserChannelAccessAndOverrides(memberRows);
  const out: CommunityChannelRow[] = [];
  for (const row of rows) {
    if (resolveViewerServerChannelPermission(row, userId, accessChannelIds, overrideByChannelId) === "none") continue;
    const {
      categoryPrivate: _cp, memberRole: _mr, viewerIsBot: _vb, viewerOwnerUserId: _vo,
      botOwnerHideMyBots: _bh, botOwnerAllowInPrivate: _ba, botOwnerAccessId: _bai, ...ch
    } = row;
    out.push(ch);
  }
  return out;
}

export function joinViewerBotVisibility<T extends { leftJoin: (table: never, on: never) => unknown }>(
  q: T, userId: string, serverIdCol: SQLWrapper, opts?: { userPrejoined?: boolean; ownerMemberPrejoined?: boolean },
): T {
  type JoinChain = { leftJoin: (table: unknown, on: unknown) => JoinChain };
  let chain = (q as unknown as JoinChain).leftJoin(communityCategory, eq(communityCategory.id, communityChannel.categoryId));
  if (!opts?.userPrejoined) chain = chain.leftJoin(user, eq(user.id, userId));
  if (!opts?.ownerMemberPrejoined) {
    chain = chain.leftJoin(
      VIEWER_BOT_OWNER_MEMBER,
      and(sql`+${user.isBot} = 1`, isNotNull(user.ownerUserId), eq(VIEWER_BOT_OWNER_MEMBER.serverId, serverIdCol), eq(VIEWER_BOT_OWNER_MEMBER.userId, user.ownerUserId)),
    );
  }
  return chain.leftJoin(
    VIEWER_BOT_OWNER_ACCESS,
    and(sql`+${user.isBot} = 1`, isNotNull(user.ownerUserId), eq(communityCategory.private, 1), eq(VIEWER_BOT_OWNER_ACCESS.channelId, communityChannel.id), eq(VIEWER_BOT_OWNER_ACCESS.userId, user.ownerUserId), eq(VIEWER_BOT_OWNER_ACCESS.relation, "access")),
  ) as unknown as T;
}

export async function listServerChannelsForViewer(db: Database, serverId: string, userId: string) {
  const [rows, memberRows] = await runBatch(db, [
    joinViewerBotVisibility(
      db
        .select(VIEWER_SERVER_CHANNEL_COLUMNS)
        .from(communityChannel)
        .leftJoin(
          communityServerMember,
          and(
            eq(communityServerMember.serverId, communityChannel.serverId),
            eq(communityServerMember.userId, userId),
          ),
        ),
      userId,
      communityChannel.serverId,
    )
      .where(and(eq(communityChannel.serverId, serverId), isNull(communityChannel.parentChannelId)))
      .orderBy(asc(communityChannel.position)),
    buildUserChannelAccessAndOverridesQuery(db, userId),
  ]);
  return filterViewerServerChannelRows(rows, memberRows, userId);
}

export async function listServerChannelsForViewerBatch(
  db: Database,
  serverIds: readonly string[],
  userId: string,
): Promise<Map<string, CommunityChannelRow[]>> {
  const uniqueServerIds = [...new Set(serverIds.filter((id) => id.length > 0))];
  const out = new Map<string, CommunityChannelRow[]>();
  if (uniqueServerIds.length === 0) return out;
  const srvIds = jsonTextSet(db, uniqueServerIds).as("viewer_srv_ids");
  const [rows, memberRows] = await runBatch(db, [
    joinViewerBotVisibility(
      db
        .select(VIEWER_SERVER_CHANNEL_COLUMNS)
        .from(srvIds)
        .crossJoin(communityServerMember)
        .crossJoin(communityChannel),
      userId,
      communityChannel.serverId,
    )
      .where(
        and(
          eq(communityServerMember.serverId, srvIds.value),
          eq(communityServerMember.userId, userId),
          eq(communityChannel.serverId, communityServerMember.serverId),
          isNull(communityChannel.parentChannelId),
        ),
      )
      .orderBy(asc(communityChannel.position)),
    buildUserChannelAccessAndOverridesQuery(db, userId),
  ]);
  for (const ch of filterViewerServerChannelRows(rows, memberRows, userId)) {
    if (!ch.serverId) continue;
    const bucket = out.get(ch.serverId);
    if (bucket) bucket.push(ch);
    else out.set(ch.serverId, [ch]);
  }
  return out;
}

export type ChannelRefDirectoryRow = {
  serverId: string;
  channelId: string;
  channelName: string;
  channelType: "text" | "forum";
};

export function groupChannelRefDirectoryRows(
  servers: Array<{ id: string; name: string; discriminator: string }>,
  channels: ChannelRefDirectoryRow[]
) {
  const channelsByServer = new Map<string, Array<{
    id: string;
    name: string;
    type: "text" | "forum";
  }>>();
  for (const channel of channels) {
    const current = channelsByServer.get(channel.serverId) ?? [];
    current.push({
      id: channel.channelId,
      name: channel.channelName,
      type: channel.channelType,
    });
    channelsByServer.set(channel.serverId, current);
  }
  return servers.map((server) => ({
    id: server.id,
    name: server.name,
    discriminator: server.discriminator,
    channels: channelsByServer.get(server.id) ?? [],
  }));
}

export async function listChannelRefDirectoryForUser(db: Database, userId: string, options: { railOrder?: boolean } = {}) {
  const serversQuery = db
    .select({ id: communityServer.id, name: communityServer.name, discriminator: communityServer.discriminator })
    .from(communityServer)
    .innerJoin(communityServerMember, and(eq(communityServerMember.serverId, communityServer.id), eq(communityServerMember.userId, userId)))
    .orderBy(asc(communityServerMember.joinedAt), asc(communityServer.id));
  const channelsQuery = db
    .select({
      serverId: communityChannel.serverId,
      channelId: communityChannel.id,
      channelName: communityChannel.name,
      channelType: communityChannel.type,
    })
    .from(communityServerMember)
    .crossJoin(communityChannel)
    .leftJoin(communityCategory, eq(communityCategory.id, communityChannel.categoryId))
    .leftJoin(
      communityChannelMember,
      and(eq(communityChannelMember.channelId, communityChannel.id), eq(communityChannelMember.userId, userId), eq(communityChannelMember.relation, "access"))
    )
    .where(
      and(
        eq(communityServerMember.userId, userId),
        eq(communityChannel.serverId, communityServerMember.serverId),
        isNull(communityChannel.parentChannelId),
        or(isNull(communityChannel.categoryId), eq(communityCategory.private, 0), eq(communityChannel.creatorId, userId), isNotNull(communityChannelMember.id)),
        channelReadableSql(userId, CHANNEL_COLUMNS)
      )
    )
    .orderBy(asc(communityServerMember.serverId), sql`${communityChannel.categoryId} IS NULL`, asc(communityCategory.position), asc(communityCategory.id), asc(communityChannel.position), asc(communityChannel.id));
  if (options.railOrder === false) {
    const [servers, channels] = await runBatch(db, [serversQuery, channelsQuery]);
    return groupChannelRefDirectoryRows(servers, channels);
  }
  const railStmts = buildServerRailSnapshotStatements(db, userId);
  const [servers, channels, memberships, folders, items, rail] = await runBatch(db, [serversQuery, channelsQuery, railStmts[0], railStmts[1], railStmts[2], railStmts[3]]);
  return groupChannelRefDirectoryRows(sortServerRailRows(projectServerRailSnapshot([memberships, folders, items, rail]), servers), channels);
}

export type VisibleTopLevelChannel = {
  id: string;
  name?: string | null;
  type: string | null;
  serverId: string | null;
  parentChannelId: string | null;
  parentMessageId?: string | null;
  archived: number | null;
  permission?: ChannelPermission;
};

export function buildUserChannelAccessAndOverridesQuery(db: Database, userId: string) {
  return db
    .select({ channelId: communityChannelMember.channelId, relation: communityChannelMember.relation, source: communityChannelMember.source })
    .from(communityChannelMember)
    .where(and(eq(communityChannelMember.userId, userId), inArray(communityChannelMember.relation, ["access", ...CHANNEL_PERMISSION_OVERRIDE_RELATIONS])));
}

export function foldUserChannelAccessAndOverrides(
  memberRows: ReadonlyArray<{ channelId: string; relation: string }>,
): {
  accessChannelIds: Set<string>;
  overrideByChannelId: Map<string, ChannelPermissionOverrideRelation>;
} {
  const rank = { perm_none: 0, perm_read: 1, poster: 2 } as const;
  const accessChannelIds = new Set<string>();
  const overrideByChannelId = new Map<string, ChannelPermissionOverrideRelation>();
  for (const row of memberRows) {
    if (row.relation === "access") {
      accessChannelIds.add(row.channelId);
    } else if (isChannelPermissionOverrideRelation(row.relation)) {
      const prev = overrideByChannelId.get(row.channelId);
      if (!prev || rank[row.relation] < rank[prev]) {
        overrideByChannelId.set(row.channelId, row.relation);
      }
    }
  }
  return { accessChannelIds, overrideByChannelId };
}

// ---------------------------------------------------------------------------
// Unified channel permission overrides (`poster` | `perm_read` | `perm_none`).
// ---------------------------------------------------------------------------

import {
  listChannelPosters,
  listChannelRelationMembers,
  MAX_CHANNEL_POSTERS_LIMIT,
} from "./channel-posters";
export { listChannelPosters, MAX_CHANNEL_POSTERS_LIMIT };

async function listChannelPermissionOverrides(
  db: Database,
  channelId: string,
  serverId: string,
  limit = MAX_CHANNEL_POSTERS_LIMIT,
) {
  const rows = await listChannelRelationMembers(db, {
    channelId,
    serverId,
    relations: CHANNEL_PERMISSION_OVERRIDE_RELATIONS,
    aliasName: "override_bot_owner_member",
    limit,
  });
  return rows.flatMap((row) => {
    const permission = overrideRelationToPermission(row.relation);
    if (!permission) return [];
    return [{ ...row, permission }];
  });
}

function queryServerMembersWithBotOwner(
  db: Database,
  serverId: string,
  opts?: { botsOnly?: boolean; aliasName?: string },
) {
  const ownerMember = alias(communityServerMember, opts?.aliasName ?? "perm_state_bot_owner");
  return db
    .select({
      userId: communityServerMember.userId,
      role: communityServerMember.role,
      isBot: user.isBot,
      ownerRole: ownerMember.role,
      ownerHideMyBots: ownerMember.hideMyBots,
    })
    .from(communityServerMember)
    .crossJoin(user)
    .leftJoin(
      ownerMember,
      and(
        eq(ownerMember.serverId, communityServerMember.serverId),
        eq(ownerMember.userId, user.ownerUserId),
      ),
    )
    .where(
      and(
        eq(communityServerMember.serverId, serverId),
        eq(user.id, communityServerMember.userId),
        ...(opts?.botsOnly ? [sql`+${user.isBot} = 1`] : []),
        isNull(user.deletedAt),
      ),
    );
}

function loadPrivateAudienceSet(
  db: Database,
  isPrivate: boolean | undefined,
  anchorId: string,
  creatorId: string | null | undefined,
): Promise<Set<string> | null> {
  return isPrivate
    ? listPrivateAnchorAudienceUserIds(db, anchorId, creatorId).then((ids) => new Set(ids))
    : Promise.resolve<Set<string> | null>(null);
}

function insertExplicitPermissionOverrideRows(
  db: Database,
  channelId: string,
  userIds: readonly string[],
  relation: ChannelPermissionOverrideRelation,
  addedBy: string,
) {
  return db
    .insert(communityChannelMember)
    .values(
      userIds.map((userId) => ({
        id: nanoid(),
        channelId,
        userId,
        relation,
        source: "explicit",
        addedBy,
      })),
    )
    .onConflictDoNothing({ target: CHANNEL_MEMBER_CONFLICT_TARGET });
}

export async function listServerChannelPermissionStates(
  db: Database,
  anchor: {
    id: string;
    serverId: string;
    creatorId: string | null;
    postingPolicy: string;
    botDefaultPermission: string;
  },
  isPrivate: boolean,
) {
  const postingPolicy = normalizeChannelPostingPolicy(anchor.postingPolicy);
  const botDefaultPermission = normalizeChannelBotDefaultPermission(anchor.botDefaultPermission);
  const overrides = await listChannelPermissionOverrides(db, anchor.id, anchor.serverId);
  const overrideByUser = new Map<string, ChannelPermissionOverrideRelation>();
  for (const row of overrides) {
    if (isChannelPermissionOverrideRelation(row.relation)) {
      overrideByUser.set(row.userId, row.relation);
    }
  }

  const readOnlyUserIds: string[] = [];
  const noAccessUserIds: string[] = [];

  if (postingPolicy === "everyone" && botDefaultPermission === "write") {
    for (const row of overrides) {
      if (row.permission === "read") readOnlyUserIds.push(row.userId);
      else if (row.permission === "none") noAccessUserIds.push(row.userId);
    }
    return { postingPolicy, botDefaultPermission, overrides, readOnlyUserIds, noAccessUserIds };
  }

  const [serverMembers, privateAudience] = await Promise.all([
    queryServerMembersWithBotOwner(db, anchor.serverId),
    loadPrivateAudienceSet(db, isPrivate, anchor.id, anchor.creatorId),
  ]);

  for (const member of serverMembers) {
    if (privateAudience && !privateAudience.has(member.userId)) continue;
    const isHiddenBot = Boolean(member.isBot) && member.ownerHideMyBots !== false;
    const permission = resolveChannelPermission(
      { postingPolicy, botDefaultPermission },
      { userId: member.userId, role: member.role, isBot: isHiddenBot ? false : Boolean(member.isBot) },
      overrideByUser.get(member.userId),
    );
    if (permission === "read") readOnlyUserIds.push(member.userId);
    else if (permission === "none") noAccessUserIds.push(member.userId);
  }

  return { postingPolicy, botDefaultPermission, overrides, readOnlyUserIds, noAccessUserIds };
}

export async function addChannelPoster(
  db: Database,
  data: { channelId: string; userId: string; addedBy: string },
) {
  const removeConflicting = db
    .delete(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, data.channelId),
        eq(communityChannelMember.userId, data.userId),
        inArray(communityChannelMember.relation, ["perm_read", "perm_none"]),
      ),
    );
  const insertPoster = insertExplicitPermissionOverrideRows(
    db, data.channelId, [data.userId], "poster", data.addedBy,
  ).returning();
  const [, inserted] = (await db.batch([removeConflicting, insertPoster] as any)) as [unknown, Array<typeof communityChannelMember.$inferSelect>];
  return inserted[0] ?? null;
}

export async function setChannelPermissionOverride(
  db: Database,
  data: {
    channelId: string;
    userId: string;
    permission: ChannelPermission;
    addedBy: string;
    targetIsBot: boolean;
  },
) {
  const nextRelation = permissionToOverrideRelation(data.permission);
  const existing = await db
    .select({ relation: communityChannelMember.relation })
    .from(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, data.channelId),
        eq(communityChannelMember.userId, data.userId),
        inArray(communityChannelMember.relation, [...CHANNEL_PERMISSION_OVERRIDE_RELATIONS]),
      ),
    );
  const previousPermission = existing.length > 0
    ? overrideRelationToPermission(existing[0]!.relation)
    : null;

  const removeOther = db
    .delete(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, data.channelId),
        eq(communityChannelMember.userId, data.userId),
        inArray(communityChannelMember.relation, [...CHANNEL_PERMISSION_OVERRIDE_RELATIONS]),
        ne(communityChannelMember.relation, nextRelation),
      ),
    );
  const insertNext = insertExplicitPermissionOverrideRows(
    db, data.channelId, [data.userId], nextRelation, data.addedBy,
  );
  await db.batch([removeOther, insertNext] as any);

  const dropped = data.permission === "none"
    ? await cleanupDroppedNonePermissionState(db, data.channelId, [data.userId], data.targetIsBot)
    : emptyDroppedPermissionResult();

  return { previousPermission, permission: data.permission, ...dropped };
}

export async function clearChannelPermissionOverride(
  db: Database,
  data: {
    channelId: string;
    userId: string;
    targetIsBot: boolean;
    resultingPermission: ChannelPermission;
    onlyRelation?: ChannelPermissionOverrideRelation;
  },
) {
  const relationFilter = data.onlyRelation
    ? eq(communityChannelMember.relation, data.onlyRelation)
    : inArray(communityChannelMember.relation, [...CHANNEL_PERMISSION_OVERRIDE_RELATIONS]);
  const deleted = await db
    .delete(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, data.channelId),
        eq(communityChannelMember.userId, data.userId),
        relationFilter,
      ),
    )
    .returning({ relation: communityChannelMember.relation });

  const previousPermission = deleted[0]
    ? overrideRelationToPermission(deleted[0].relation)
    : null;
  if (deleted.length === 0) {
    return { removed: false, previousPermission: null as ChannelPermission | null, ...emptyDroppedPermissionResult() };
  }

  const dropped = data.resultingPermission === "none"
    ? await cleanupDroppedNonePermissionState(db, data.channelId, [data.userId], data.targetIsBot)
    : emptyDroppedPermissionResult();

  return { removed: true, previousPermission, ...dropped };
}

export async function transitionChannelBotDefaultPermission(
  db: Database,
  params: {
    channelId: string;
    serverId: string;
    previousPermission: ChannelBotDefaultPermission;
    nextPermission: ChannelBotDefaultPermission;
    actorUserId: string;
    isPrivate?: boolean;
    creatorId?: string | null;
  },
) {
  const updated = await updateChannel(db, params.channelId, {
    botDefaultPermission: params.nextPermission,
  });
  if (!updated) return null;

  const tighteningFromWrite = params.previousPermission === "write" && params.nextPermission !== "write";
  const tighteningReadToNone = params.previousPermission === "read" && params.nextPermission === "none";
  if (!tighteningFromWrite && !tighteningReadToNone) {
    return {
      channel: updated,
      preservedAdminBotIds: [] as string[],
      revokedReadBotIds: [] as string[],
      ...emptyDroppedPermissionResult(),
    };
  }

  const [serverBots, existingOverrides, privateAudience] = await Promise.all([
    queryServerMembersWithBotOwner(db, params.serverId, { botsOnly: true, aliasName: "bot_owner_member" }),
    db
      .select({
        userId: communityChannelMember.userId,
        relation: communityChannelMember.relation,
      })
      .from(communityChannelMember)
      .where(
        and(
          eq(communityChannelMember.channelId, params.channelId),
          inArray(communityChannelMember.relation, [...CHANNEL_PERMISSION_OVERRIDE_RELATIONS]),
        ),
      ),
    loadPrivateAudienceSet(db, params.isPrivate, params.channelId, params.creatorId ?? updated.creatorId),
  ]);

  const overrideByUser = new Map<string, string>();
  for (const row of existingOverrides) overrideByUser.set(row.userId, row.relation);

  const preservedAdminBotIds: string[] = [];
  const droppedBotIds: string[] = [];
  for (const bot of serverBots) {
    if (bot.ownerHideMyBots !== false) continue;
    if (privateAudience && !privateAudience.has(bot.userId)) continue;
    if (overrideByUser.has(bot.userId)) continue;
    if (tighteningFromWrite && canManageServer(bot.ownerRole)) {
      preservedAdminBotIds.push(bot.userId);
    } else {
      droppedBotIds.push(bot.userId);
    }
  }

  if (preservedAdminBotIds.length > 0) {
    const inserts = chunk(preservedAdminBotIds, maxRowsPerInsert(6)).map((batch) =>
      insertExplicitPermissionOverrideRows(db, params.channelId, batch, "poster", params.actorUserId),
    );
    await db.batch(inserts as any);
  }

  const revokedReadBotIds = params.nextPermission === "none" ? [...droppedBotIds] : [];
  const dropped = params.nextPermission === "none" && droppedBotIds.length > 0
    ? await cleanupDroppedNonePermissionState(db, params.channelId, droppedBotIds, true)
    : emptyDroppedPermissionResult();

  return { channel: updated, preservedAdminBotIds, revokedReadBotIds, ...dropped };
}

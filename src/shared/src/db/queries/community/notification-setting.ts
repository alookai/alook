import { channelReadableSql } from "./channel";
import { eq, and, asc, gt, or, isNull, isNotNull, exists, notExists, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { nanoid } from "nanoid";
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityNotificationSetting,
  communityServerMember,
} from "../../community-schema"
import { user } from "../../schema";
import type { Database } from "../..";
import {
  accountReadStateRevisionBuilder,
  advanceReadStateRevisionWhenBuilder,
} from "./read-state";
import { advanceReadStateRevisionsForUsersBuilder } from "./read-state-revision";
import type { NotificationLevelValue } from "../../../constants/community";
import {
  channelDefaultLevelSql,
  currentEffectiveLevelSql,
  effectiveChannelDefaultSql,
  serverDefaultLevelSql,
} from "./notification-eligibility";


export function policyAllows(
  level: NotificationLevelValue,
  hasAttention: boolean,
): boolean {
  if (level === "nothing") return false;
  return level === "all" || hasAttention;
}

export async function getSettings(db: Database, userId: string) {
  return db
    .select()
    .from(communityNotificationSetting)
    .where(eq(communityNotificationSetting.userId, userId));
}

export async function getServerSetting(
  db: Database,
  userId: string,
  serverId: string,
) {
  const rows = await db
    .select()
    .from(communityNotificationSetting)
    .where(
      and(
        eq(communityNotificationSetting.userId, userId),
        eq(communityNotificationSetting.serverId, serverId),
        isNull(communityNotificationSetting.channelId),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function getChannelSetting(
  db: Database,
  userId: string,
  channelId: string,
) {
  const rows = await db
    .select()
    .from(communityNotificationSetting)
    .where(
      and(
        eq(communityNotificationSetting.userId, userId),
        eq(communityNotificationSetting.channelId, channelId),
        isNull(communityNotificationSetting.serverId),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

type MutationScope =
  | { kind: "server"; id: string }
  | { kind: "channel"; id: string };

type SettingChange =
  | { kind: "set-server"; id: string; level: string }
  | { kind: "remove-server"; id: string }
  | { kind: "set-channel"; id: string; level: string }
  | { kind: "remove-channel"; id: string };

function affectedChannelWhere(scope: MutationScope) {
  return scope.kind === "server"
    ? eq(communityChannel.serverId, scope.id)
    : or(
        eq(communityChannel.id, scope.id),
        eq(communityChannel.parentChannelId, scope.id),
      )!;
}

function settingLevelForChannelSql(
  userId: string,
  channelId: SQLWrapper,
  extraWhere?: ReturnType<typeof sql>,
) {
  return sql`(
    select ${communityNotificationSetting.level}
    from ${communityNotificationSetting}
    where ${communityNotificationSetting.userId} = ${userId}
      and ${communityNotificationSetting.channelId} = ${channelId}
      ${extraWhere ? sql`and ${extraWhere}` : sql``}
    limit 1
  )`;
}

function serverLevelSql(userId: string) {
  return sql`(
    select ${communityNotificationSetting.level}
    from ${communityNotificationSetting}
    where ${communityNotificationSetting.userId} = ${userId}
      and ${communityNotificationSetting.serverId} = ${communityChannel.serverId}
      and ${communityNotificationSetting.channelId} is null
    limit 1
  )`;
}

/** Effective level each affected channel will have after the requested write. */
function nextEffectiveLevelSql(userId: string, change: SettingChange) {
  if (change.kind === "set-server") {
    return sql<NotificationLevelValue>`coalesce(
      ${settingLevelForChannelSql(userId, communityChannel.id)},
      ${settingLevelForChannelSql(userId, communityChannel.parentChannelId)},
      ${change.level}
    )`;
  }

  if (change.kind === "remove-server") {
    return sql<NotificationLevelValue>`coalesce(
      ${settingLevelForChannelSql(userId, communityChannel.id)},
      ${settingLevelForChannelSql(userId, communityChannel.parentChannelId)},
      ${communityChannel.defaultNotificationLevel},
      ${channelDefaultLevelSql(communityChannel.parentChannelId)},
      ${serverDefaultLevelSql(communityChannel.serverId)},
      'all'
    )`;
  }

  if (change.kind === "set-channel") {
    return sql<NotificationLevelValue>`case
      when ${communityChannel.id} = ${change.id} then ${change.level}
      else coalesce(
        ${settingLevelForChannelSql(userId, communityChannel.id)},
        ${change.level}
      )
    end`;
  }

  // Remove the target override from the resolver without actually deleting it
  // yet. For the target, its direct parent remains eligible inheritance; for
  // a child, parentChannelId === target and must be excluded as the row being
  // removed. A child's own override still wins and therefore yields no change.
  return sql<NotificationLevelValue>`coalesce(
    ${settingLevelForChannelSql(
      userId,
      communityChannel.id,
      sql`${communityChannel.id} <> ${change.id}`,
    )},
    ${settingLevelForChannelSql(
      userId,
      communityChannel.parentChannelId,
      sql`${communityChannel.parentChannelId} <> ${change.id}`,
    )},
    ${serverLevelSql(userId)},
    ${effectiveChannelDefaultSql(communityChannel.defaultNotificationLevel, communityChannel.type)},
    ${channelDefaultLevelSql(communityChannel.parentChannelId)},
    ${serverDefaultLevelSql(communityChannel.serverId)},
    'all'
  )`;
}

function effectivePolicyChangesCondition(
  db: Database,
  userId: string,
  change: SettingChange,
) {
  const scope: MutationScope = change.kind === "set-server" || change.kind === "remove-server"
    ? { kind: "server", id: change.id }
    : { kind: "channel", id: change.id };
  const channelSql = {
    id: communityChannel.id,
    serverId: communityChannel.serverId,
    parentChannelId: communityChannel.parentChannelId,
    defaultNotificationLevel: communityChannel.defaultNotificationLevel,
    type: communityChannel.type,
  };
  return exists(db
    .select({ one: sql<number>`1` })
    .from(communityChannel)
    .where(
      and(
        affectedChannelWhere(scope),
        channelReadableSql(userId, { ...channelSql, type: communityChannel.type, creatorId: communityChannel.creatorId }),
        sql`${currentEffectiveLevelSql(userId, channelSql)} <> ${nextEffectiveLevelSql(userId, change)}`,
      ),
    ));
}

async function applySettingMutation<TRow>(
  db: Database,
  userId: string,
  change: SettingChange,
  mutation: PromiseLike<TRow[]>,
  actorKind: "human" | "bot",
): Promise<{ row: TRow | null; readStateRevision: number | null }> {
  if (actorKind === "bot") {
    const rows = await mutation;
    return { row: rows[0] ?? null, readStateRevision: null };
  }
  const effectChanges = effectivePolicyChangesCondition(db, userId, change);
  const results = await db.batch([
    advanceReadStateRevisionWhenBuilder(db, userId, effectChanges),
    mutation,
    accountReadStateRevisionBuilder(db, userId),
  ] as any) as unknown[];
  const changed = (results[0] as Array<{ revision: number }>).length > 0;
  const rows = (results[1] as TRow[]) ?? [];
  const revision = (results[2] as Array<{ revision: number }>)[0]?.revision ?? 0;
  return { row: rows[0] ?? null, readStateRevision: changed ? revision : null };
}

export async function setServerLevel(
  db: Database,
  data: { userId: string; serverId: string; level: string; actorKind: "human" | "bot" }
) {
  const mutation = db
    .insert(communityNotificationSetting)
    .values({
      id: nanoid(),
      userId: data.userId,
      serverId: data.serverId,
      channelId: null,
      level: data.level,
    })
    .onConflictDoUpdate({
      target: [
        communityNotificationSetting.userId,
        communityNotificationSetting.serverId,
      ],
      targetWhere: isNotNull(communityNotificationSetting.serverId),
      set: { level: data.level },
    })
    .returning();

  const { row, readStateRevision } = await applySettingMutation(
    db,
    data.userId,
    { kind: "set-server", id: data.serverId, level: data.level },
    mutation,
    data.actorKind,
  );
  return { setting: row!, readStateRevision };
}

export async function setChannelLevel(
  db: Database,
  data: { userId: string; channelId: string; level: string; actorKind: "human" | "bot" }
) {
  const mutation = db
    .insert(communityNotificationSetting)
    .values({
      id: nanoid(),
      userId: data.userId,
      serverId: null,
      channelId: data.channelId,
      level: data.level,
    })
    .onConflictDoUpdate({
      target: [
        communityNotificationSetting.userId,
        communityNotificationSetting.channelId,
      ],
      targetWhere: isNotNull(communityNotificationSetting.channelId),
      set: { level: data.level },
    })
    .returning();

  const { row, readStateRevision } = await applySettingMutation(
    db,
    data.userId,
    { kind: "set-channel", id: data.channelId, level: data.level },
    mutation,
    data.actorKind,
  );
  return { setting: row!, readStateRevision };
}

export async function removeChannelOverride(
  db: Database,
  data: { userId: string; channelId: string; actorKind: "human" | "bot" }
) {
  const mutation = db
    .delete(communityNotificationSetting)
    .where(
      and(
        eq(communityNotificationSetting.userId, data.userId),
        eq(communityNotificationSetting.channelId, data.channelId),
        isNotNull(communityNotificationSetting.channelId)
      )
    )
    .returning();

  const { row, readStateRevision } = await applySettingMutation(
    db,
    data.userId,
    { kind: "remove-channel", id: data.channelId },
    mutation,
    data.actorKind,
  );
  return { setting: row, readStateRevision };
}

export async function removeServerOverride(
  db: Database,
  data: { userId: string; serverId: string; actorKind: "human" | "bot" },
) {
  const mutation = db
    .delete(communityNotificationSetting)
    .where(
      and(
        eq(communityNotificationSetting.userId, data.userId),
        eq(communityNotificationSetting.serverId, data.serverId),
        isNull(communityNotificationSetting.channelId),
      ),
    )
    .returning();

  const { row, readStateRevision } = await applySettingMutation(
    db,
    data.userId,
    { kind: "remove-server", id: data.serverId },
    mutation,
    data.actorKind,
  );
  return { setting: row, readStateRevision };
}

const SERVER_DEFAULT_REVISION_BATCH_SIZE = 100;

export async function advanceReadStateRevisionsForServerDefaultNotificationChange(
  db: Database,
  serverId: string,
): Promise<Array<{ userId: string; revision: number }>> {
  const revisions: Array<{ userId: string; revision: number }> = [];
  let cursorUserId: string | null = null;

  for (;;) {
    const rows = await db
      .select({ userId: communityServerMember.userId })
      .from(communityServerMember)
      .crossJoin(user)
      .where(
        and(
          eq(communityServerMember.serverId, serverId),
          ...(cursorUserId ? [gt(communityServerMember.userId, cursorUserId)] : []),
          eq(user.id, communityServerMember.userId),
          sql`+${user.isBot} = 0`,
          sql`+${user.deletedAt} IS NULL`,
          notExists(
            db
              .select({ id: communityNotificationSetting.id })
              .from(communityNotificationSetting)
              .where(
                and(
                  eq(communityNotificationSetting.userId, communityServerMember.userId),
                  eq(communityNotificationSetting.serverId, serverId),
                  isNull(communityNotificationSetting.channelId),
                ),
              ),
          ),
        ),
      )
      .orderBy(asc(communityServerMember.userId))
      .limit(SERVER_DEFAULT_REVISION_BATCH_SIZE);

    if (rows.length === 0) break;
    const batchUserIds = rows.map((row) => row.userId);
    const updated = await advanceReadStateRevisionsForUsersBuilder(
      db,
      batchUserIds,
      sql<boolean>`1 = 1`,
    );
    revisions.push(...updated);
    if (rows.length < SERVER_DEFAULT_REVISION_BATCH_SIZE) break;
    cursorUserId = batchUserIds[batchUserIds.length - 1]!;
  }

  return revisions;
}

/**
 * Advance account read-state revisions for human server members whose effective
 * notification level on `channelId` (or its child threads) may change when an
 * admin updates `community_channel.default_notification_level`.
 *
 * For private channels, only accessible members (`community_channel_member`
 * with `relation = 'access'` plus the channel creator if still a server member)
 * are eligible. Users who already set a personal server-level override or a
 * personal override on `channelId` are unaffected (`user_channel` /
 * `user_parent` / `user_server` all take precedence over `channel_default` and
 * `parent_default`) and skipped via indexed LEFT JOIN anti-joins.
 */
export async function advanceReadStateRevisionsForChannelDefaultNotificationChange(
  db: Database,
  serverId: string,
  channelId: string,
  opts?: { isPrivate?: boolean; creatorId?: string | null },
): Promise<Array<{ userId: string; revision: number }>> {
  let isPrivate = opts?.isPrivate;
  let creatorId = opts?.creatorId ?? null;
  if (isPrivate === undefined) {
    const channelRows = await db
      .select({
        creatorId: communityChannel.creatorId,
        categoryPrivate: communityCategory.private,
      })
      .from(communityChannel)
      .leftJoin(communityCategory, eq(communityCategory.id, communityChannel.categoryId))
      .where(eq(communityChannel.id, channelId))
      .limit(1);
    const channelRow = channelRows[0];
    if (!channelRow) return [];
    isPrivate = !!channelRow.categoryPrivate;
    creatorId = channelRow.creatorId;
  }

  const serverOverride = alias(communityNotificationSetting, "cns_ch_default_srv");
  const channelOverride = alias(communityNotificationSetting, "cns_ch_default_ch");
  const revisions: Array<{ userId: string; revision: number }> = [];
  let cursorUserId: string | null = null;

  if (isPrivate) {
    let creatorHandled = !creatorId;

    for (;;) {
      const rows = await db
        .select({ userId: communityChannelMember.userId })
        .from(communityChannelMember)
        .crossJoin(communityServerMember)
        .crossJoin(user)
        .leftJoin(
          serverOverride,
          and(
            eq(serverOverride.userId, communityChannelMember.userId),
            eq(serverOverride.serverId, serverId),
            isNotNull(serverOverride.serverId),
            isNull(serverOverride.channelId),
          ),
        )
        .leftJoin(
          channelOverride,
          and(
            eq(channelOverride.userId, communityChannelMember.userId),
            eq(channelOverride.channelId, channelId),
            isNotNull(channelOverride.channelId),
          ),
        )
        .where(
          and(
            eq(communityChannelMember.channelId, channelId),
            eq(communityChannelMember.relation, "access"),
            ...(cursorUserId ? [gt(communityChannelMember.userId, cursorUserId)] : []),
            eq(communityServerMember.serverId, serverId),
            eq(communityServerMember.userId, communityChannelMember.userId),
            eq(user.id, communityChannelMember.userId),
            sql`+${user.isBot} = 0`,
            sql`+${user.deletedAt} IS NULL`,
            isNull(serverOverride.id),
            isNull(channelOverride.id),
          ),
        )
        .orderBy(asc(communityChannelMember.userId))
        .limit(SERVER_DEFAULT_REVISION_BATCH_SIZE);

      if (rows.length === 0) break;
      const batchUserIds = rows.map((row) => row.userId);
      if (creatorId && batchUserIds.includes(creatorId)) {
        creatorHandled = true;
      }
      const updated = await advanceReadStateRevisionsForUsersBuilder(
        db,
        batchUserIds,
        sql<boolean>`1 = 1`,
      );
      revisions.push(...updated);
      if (rows.length < SERVER_DEFAULT_REVISION_BATCH_SIZE) break;
      cursorUserId = batchUserIds[batchUserIds.length - 1]!;
    }

    if (!creatorHandled && creatorId) {
      const creatorRows = await db
        .select({ userId: communityServerMember.userId })
        .from(communityServerMember)
        .crossJoin(user)
        .leftJoin(
          serverOverride,
          and(
            eq(serverOverride.userId, communityServerMember.userId),
            eq(serverOverride.serverId, serverId),
            isNotNull(serverOverride.serverId),
            isNull(serverOverride.channelId),
          ),
        )
        .leftJoin(
          channelOverride,
          and(
            eq(channelOverride.userId, communityServerMember.userId),
            eq(channelOverride.channelId, channelId),
            isNotNull(channelOverride.channelId),
          ),
        )
        .where(
          and(
            eq(communityServerMember.serverId, serverId),
            eq(communityServerMember.userId, creatorId),
            eq(user.id, communityServerMember.userId),
            sql`+${user.isBot} = 0`,
            sql`+${user.deletedAt} IS NULL`,
            isNull(serverOverride.id),
            isNull(channelOverride.id),
          ),
        )
        .limit(1);
      if (creatorRows.length > 0) {
        const updated = await advanceReadStateRevisionsForUsersBuilder(
          db,
          [creatorId],
          sql<boolean>`1 = 1`,
        );
        revisions.push(...updated);
      }
    }

    return revisions;
  }

  for (;;) {
    const rows = await db
      .select({ userId: communityServerMember.userId })
      .from(communityServerMember)
      .crossJoin(user)
      .leftJoin(
        serverOverride,
        and(
          eq(serverOverride.userId, communityServerMember.userId),
          eq(serverOverride.serverId, serverId),
          isNotNull(serverOverride.serverId),
          isNull(serverOverride.channelId),
        ),
      )
      .leftJoin(
        channelOverride,
        and(
          eq(channelOverride.userId, communityServerMember.userId),
          eq(channelOverride.channelId, channelId),
          isNotNull(channelOverride.channelId),
        ),
      )
      .where(
        and(
          eq(communityServerMember.serverId, serverId),
          ...(cursorUserId ? [gt(communityServerMember.userId, cursorUserId)] : []),
          eq(user.id, communityServerMember.userId),
          sql`+${user.isBot} = 0`,
          sql`+${user.deletedAt} IS NULL`,
          isNull(serverOverride.id),
          isNull(channelOverride.id),
        ),
      )
      .orderBy(asc(communityServerMember.userId))
      .limit(SERVER_DEFAULT_REVISION_BATCH_SIZE);

    if (rows.length === 0) break;
    const batchUserIds = rows.map((row) => row.userId);
    const updated = await advanceReadStateRevisionsForUsersBuilder(
      db,
      batchUserIds,
      sql<boolean>`1 = 1`,
    );
    revisions.push(...updated);
    if (rows.length < SERVER_DEFAULT_REVISION_BATCH_SIZE) break;
    cursorUserId = batchUserIds[batchUserIds.length - 1]!;
  }

  return revisions;
}

import { and, asc, count, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityPushDevice,
  communityServerMember,
} from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { runAtomicBatch, runBatch } from "../../batch";
import { chunk, maxRowsPerInsert } from "../chunk";
import { jsonTextSet } from "../json-set";
import { user } from "../../schema";
import type { Database } from "../..";
import { PARTICIPANT_SOURCE } from "../../../constants/community";
import { ROLES } from "../../../lib/community-roles";
import { normalizeChannelBotDefaultPermission } from "../../../lib/community-capabilities";
import { createBotOwnerMemberJoinPlan } from "./channel-readable-sql";

export type ChannelScopeDescriptor = {
  id: string;
  type: string;
  serverId: string | null;
  categoryId: string | null;
  parentChannelId: string | null;
  creatorId: string | null;
  anchorId: string;
  anchorType?: string | null;
  anchorCreatorId: string | null;
  anchorBotDefaultPermission: string;
  isPrivate: boolean;
};

function selectChannelAnchorRows(db: Database, channelIds: readonly string[]) {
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
  return db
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
    .where(
      channelIds.length === 1
        ? eq(communityChannel.id, channelIds[0]!)
        : inArray(communityChannel.id, jsonTextSet(db, channelIds)),
    );
}

export async function getChannelScopeDescriptors(
  db: Database,
  channelIds: readonly string[],
): Promise<ChannelScopeDescriptor[]> {
  if (channelIds.length === 0) return [];
  const query = selectChannelAnchorRows(db, channelIds);
  const rows = channelIds.length === 1 ? await query.limit(1) : await query;
  return rows.map((row) => ({
    id: row.id,
    type: row.type,
    serverId: row.serverId,
    categoryId: row.categoryId,
    parentChannelId: row.parentChannelId,
    creatorId: row.creatorId,
    anchorId: row.anchorId ?? row.parentChannelId ?? row.id,
    anchorType: row.anchorType ?? row.type,
    anchorCreatorId: row.anchorCreatorId ?? null,
    anchorBotDefaultPermission: row.anchorBotDefaultPermission ?? "write",
    isPrivate: (row.anchorPrivate ?? 0) === 1,
  }));
}

export async function getChannelScopeDescriptor(
  db: Database,
  channelId: string,
): Promise<ChannelScopeDescriptor | null> {
  return (await getChannelScopeDescriptors(db, [channelId]))[0] ?? null;
}

export async function isChannelPrivate(db: Database, channelId: string): Promise<boolean> {
  const [row] = await selectChannelAnchorRows(db, [channelId]).limit(1);
  return row?.anchorType === "group_dm" || (row?.anchorPrivate ?? 0) === 1;
}

export const MAX_CHANNEL_POSTERS_LIMIT = 200;

export async function listChannelRelationMembers(
  db: Database,
  input: {
    channelId: string;
    serverId: string;
    relations: readonly string[];
    aliasName: string;
    limit?: number;
  },
) {
  const safeLimit = Math.max(1, Math.min(input.limit ?? MAX_CHANNEL_POSTERS_LIMIT, MAX_CHANNEL_POSTERS_LIMIT));
  const relationFilter =
    input.relations.length === 1
      ? eq(communityChannelMember.relation, input.relations[0]!)
      : inArray(communityChannelMember.relation, [...input.relations]);
  const ownerPlan = createBotOwnerMemberJoinPlan(input.aliasName, {
    botUser: user,
    serverId: communityServerMember.serverId,
  });
  return ownerPlan
    .apply(
      db
        .select({
          userId: communityChannelMember.userId,
          relation: communityChannelMember.relation,
          addedBy: communityChannelMember.addedBy,
          addedAt: communityChannelMember.addedAt,
          name: user.name,
          discriminator: user.discriminator,
          image: user.image,
          avatarVersion: user.avatarVersion,
          isBot: user.isBot,
          ownerUserId: user.ownerUserId,
          ownerHideMyBots: ownerPlan
            .effectiveFlag(communityServerMember.hideMyBots)
            .as("effective_hide_my_bots"),
          role: communityServerMember.role,
        })
        .from(communityChannelMember)
        .crossJoin(communityServerMember)
        .crossJoin(user),
    )
    .where(
      and(
        eq(communityChannelMember.channelId, input.channelId),
        relationFilter,
        eq(communityServerMember.serverId, input.serverId),
        eq(communityServerMember.userId, communityChannelMember.userId),
        eq(user.id, communityChannelMember.userId),
        isNull(user.deletedAt),
      ),
    )
    .orderBy(asc(user.name), asc(communityChannelMember.userId))
    .limit(safeLimit);
}

export async function listChannelPosters(
  db: Database,
  channelId: string,
  serverId: string,
  limit = MAX_CHANNEL_POSTERS_LIMIT,
) {
  const rows = await listChannelRelationMembers(db, {
    channelId,
    serverId,
    relations: ["poster"],
    aliasName: "poster_bot",
    limit,
  });
  return rows.map(({ relation: _relation, ...rest }) => rest);
}

/**
 * Lists server members who can read a public server channel anchor.
 * Hidden bots (with an owner member and `bot_member.hide_my_bots = 1`) are treated identically to human
 * members for `bot_default_permission` so setting `botDefaultPermission: "none"`
 * never unmasks hidden bots via presence/roster diffing; orphan bots fail closed.
 */
export function buildListReadableServerChannelMemberUserIdsQuery(
  db: Database,
  serverId: string,
  anchorId: string,
  botDefaultPermission?: string | null,
  limit?: number,
) {
  const botDefault = normalizeChannelBotDefaultPermission(botDefaultPermission);
  const ownerPlan = createBotOwnerMemberJoinPlan("readable_bot", {
    botUser: user,
    serverId,
  });
  const permNoneRow = alias(communityChannelMember, "readable_perm_none");
  const posterRow = alias(communityChannelMember, "readable_bot_poster");
  const permReadRow = alias(communityChannelMember, "readable_bot_perm_read");
  const isHumanAdmin = and(
    inArray(communityServerMember.role, [ROLES.OWNER, ROLES.ADMIN]),
    sql`COALESCE(${user.isBot}, 0) = 0`,
  );

  const baseQuery = ownerPlan
    .apply(
      db
        .select({ userId: communityServerMember.userId })
        .from(communityServerMember)
        .leftJoin(user, eq(user.id, communityServerMember.userId)),
    )
    .leftJoin(
      permNoneRow,
      and(
        eq(permNoneRow.channelId, anchorId),
        eq(permNoneRow.userId, communityServerMember.userId),
        eq(permNoneRow.relation, "perm_none"),
      ),
    );

  if (botDefault === "none") {
    const q = baseQuery
      .leftJoin(
        posterRow,
        and(
          eq(posterRow.channelId, anchorId),
          eq(posterRow.userId, communityServerMember.userId),
          eq(posterRow.relation, "poster"),
        ),
      )
      .leftJoin(
        permReadRow,
        and(
          eq(permReadRow.channelId, anchorId),
          eq(permReadRow.userId, communityServerMember.userId),
          eq(permReadRow.relation, "perm_read"),
        ),
      )
      .where(
        and(
          eq(communityServerMember.serverId, serverId),
          or(
            isHumanAdmin,
            and(
              isNull(permNoneRow.id),
              or(
                sql`COALESCE(${user.isBot}, 0) = 0`,
                sql`
                  CASE
                    WHEN ${ownerPlan.ownerMember.id} IS NULL THEN 0
                    ELSE COALESCE(${communityServerMember.hideMyBots}, 0)
                  END = 1
                `,
                isNotNull(posterRow.id),
                isNotNull(permReadRow.id),
              ),
            ),
          ),
        ),
      );
    return limit !== undefined ? q.limit(limit) : q;
  }

  const q = baseQuery.where(
    and(
      eq(communityServerMember.serverId, serverId),
      or(isHumanAdmin, isNull(permNoneRow.id)),
    ),
  );
  return limit !== undefined ? q.limit(limit) : q;
}

export async function listReadableServerChannelMemberUserIds(
  db: Database,
  serverId: string,
  anchorId: string,
  botDefaultPermission?: string | null,
  limit?: number,
): Promise<string[]> {
  const rows = await buildListReadableServerChannelMemberUserIdsQuery(
    db,
    serverId,
    anchorId,
    botDefaultPermission,
    limit,
  );
  return rows.map((row) => row.userId);
}

/**
 * Targeted O(bots + pushDevices) recipient query for large public server channels
 * (> 50 members) where online browsers are fetched via 1 ScopeRoom presence RPC
 * instead of materializing all 50k+ server member IDs into JS / WS-DO batches.
 * Excludes `perm_none` users in SQL (human owners/admins bypass `perm_none`).
 */
export async function listPublicServerTargetedRecipientUserIds(
  db: Database,
  serverId: string,
  channelId: string,
): Promise<string[]> {
  const botPermNone = alias(communityChannelMember, "targeted_bot_perm_none");
  const pushPermNone = alias(communityChannelMember, "targeted_push_perm_none");
  const isHumanAdmin = and(
    sql`COALESCE(${user.isBot}, 0) = 0`,
    or(
      eq(communityServerMember.role, "owner"),
      eq(communityServerMember.role, "admin"),
    ),
  );
  const [botRows, pushRows] = await runBatch(db, [
    db
      .select({ userId: communityServerMember.userId })
      .from(communityServerMember)
      .innerJoin(
        communityBotBinding,
        and(
          eq(communityBotBinding.userId, communityServerMember.userId),
          eq(communityBotBinding.isActive, true),
        ),
      )
      .leftJoin(
        botPermNone,
        and(
          eq(botPermNone.channelId, channelId),
          eq(botPermNone.userId, communityServerMember.userId),
          eq(botPermNone.relation, "perm_none"),
        ),
      )
      .where(
        and(
          eq(communityServerMember.serverId, serverId),
          isNull(botPermNone.id),
        ),
      ),
    db
      .select({ userId: communityServerMember.userId })
      .from(communityServerMember)
      .innerJoin(
        communityPushDevice,
        and(
          eq(communityPushDevice.userId, communityServerMember.userId),
          isNull(communityPushDevice.disabledAt),
        ),
      )
      .innerJoin(user, eq(user.id, communityServerMember.userId))
      .leftJoin(
        pushPermNone,
        and(
          eq(pushPermNone.channelId, channelId),
          eq(pushPermNone.userId, communityServerMember.userId),
          eq(pushPermNone.relation, "perm_none"),
        ),
      )
      .where(
        and(
          eq(communityServerMember.serverId, serverId),
          or(isHumanAdmin, isNull(pushPermNone.id)),
        ),
      ),
  ]);
  return [...new Set([...botRows.map((r) => r.userId), ...pushRows.map((r) => r.userId)])];
}

export async function countServerChannels(db: Database, serverId: string): Promise<number> {
  const rows = await db
    .select({ cnt: count() })
    .from(communityChannel)
    .where(and(eq(communityChannel.serverId, serverId), isNull(communityChannel.parentChannelId)));
  return rows[0]?.cnt ?? 0;
}

export async function isChannelMember(
  db: Database,
  channelId: string,
  userId: string,
  relation: string = "access",
): Promise<boolean> {
  const rows = await db
    .select({ id: communityChannelMember.id })
    .from(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, channelId),
        eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, relation),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

export async function createChannelMembers(
  db: Database,
  data: { channelId: string; userIds: readonly string[]; addedBy?: string | null },
): Promise<void> {
  const uniqueIds = [...new Set(data.userIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return;
  const batches = chunk(uniqueIds, maxRowsPerInsert(7)).map((ids) =>
    db
      .insert(communityChannelMember)
      .values(
        ids.map((userId) => ({
          channelId: data.channelId,
          userId,
          addedBy: data.addedBy ?? null,
          relation: "access",
          source: PARTICIPANT_SOURCE.ADDED,
        })),
      )
      .onConflictDoNothing({
        target: [
          communityChannelMember.channelId,
          communityChannelMember.userId,
          communityChannelMember.relation,
        ],
      }),
  );
  await runAtomicBatch(db, batches);
}

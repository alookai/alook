import { and, asc, eq, inArray, isNotNull, isNull, or, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityChannelMember,
  communityPushDevice,
  communityServerMember,
} from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { runBatch } from "../../batch";
import { user } from "../../schema";
import type { Database } from "../..";
import { ROLES } from "../../../lib/community-roles";
import { normalizeChannelBotDefaultPermission } from "../../../lib/community-capabilities";

export const MAX_CHANNEL_POSTERS_LIMIT = 200;

export function channelPermissionOverrideSql(
  anchorChannelIdExpr: SQLWrapper | string,
  userIdExpr: SQLWrapper | string,
) {
  return sql<string | null>`(
    select ${communityChannelMember.relation} from ${communityChannelMember}
    where ${communityChannelMember.channelId} = ${anchorChannelIdExpr}
      and ${communityChannelMember.userId} = ${userIdExpr}
      and ${communityChannelMember.relation} in ('poster', 'perm_read', 'perm_none')
    order by case ${communityChannelMember.relation} when 'perm_none' then 0 when 'perm_read' then 1 else 2 end
    limit 1
  )`;
}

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
  const ownerMember = alias(communityServerMember, input.aliasName);
  const relationFilter =
    input.relations.length === 1
      ? eq(communityChannelMember.relation, input.relations[0]!)
      : inArray(communityChannelMember.relation, [...input.relations]);
  return db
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
      ownerHideMyBots: ownerMember.hideMyBots,
      role: communityServerMember.role,
    })
    .from(communityChannelMember)
    .crossJoin(communityServerMember)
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
    aliasName: "poster_bot_owner_member",
    limit,
  });
  return rows.map(({ relation: _relation, ...rest }) => rest);
}

/**
 * Lists server members who can read a public server channel anchor.
 * Hidden bots (`owner_member.hide_my_bots !== 0`) are treated identically to human
 * members for `bot_default_permission` so setting `botDefaultPermission: "none"`
 * never unmasks hidden bots via presence/roster diffing.
 */
export async function listReadableServerChannelMemberUserIds(
  db: Database,
  serverId: string,
  anchorId: string,
  botDefaultPermission?: string | null,
  limit?: number,
): Promise<string[]> {
  const botDefault = normalizeChannelBotDefaultPermission(botDefaultPermission);
  const ownerMember = alias(communityServerMember, "readable_bot_owner_member");
  const permNoneRow = alias(communityChannelMember, "readable_perm_none");
  const posterRow = alias(communityChannelMember, "readable_bot_poster");
  const permReadRow = alias(communityChannelMember, "readable_bot_perm_read");
  const isHumanAdmin = and(
    inArray(communityServerMember.role, [ROLES.OWNER, ROLES.ADMIN]),
    sql`COALESCE(${user.isBot}, 0) = 0`,
  );

  const baseQuery = db
    .select({ userId: communityServerMember.userId })
    .from(communityServerMember)
    .leftJoin(user, eq(user.id, communityServerMember.userId))
    .leftJoin(
      ownerMember,
      and(
        eq(ownerMember.serverId, serverId),
        eq(ownerMember.userId, user.ownerUserId),
      ),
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
                sql`COALESCE(${ownerMember.hideMyBots}, 1) = 1`,
                isNotNull(posterRow.id),
                isNotNull(permReadRow.id),
              ),
            ),
          ),
        ),
      );
    const rows = limit !== undefined ? await q.limit(limit) : await q;
    return rows.map((row) => row.userId);
  }

  const q = baseQuery.where(
    and(
      eq(communityServerMember.serverId, serverId),
      or(isHumanAdmin, isNull(permNoneRow.id)),
    ),
  );
  const rows = limit !== undefined ? await q.limit(limit) : await q;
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

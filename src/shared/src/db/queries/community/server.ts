import { eq, and, asc, exists, inArray, isNull, sql, count } from "drizzle-orm";
import {
  accountChannelCursor,
  communityServer,
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityServerMember,
  communityMention,
  UNREAD_MENTION_SQL,
  communityMessage,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatch } from "../../batch";
import { nanoid } from "nanoid";
import { D1_MAX_IN_PARAMS, queryInChunks } from "../chunk";
import { jsonTextSet } from "../json-set";
import { MENTION_KIND } from "../../../constants/community";
import { withUniqueDiscriminator } from "../user";
import { parseNameAndTag } from "../../../lib/discriminator";
import { notificationEligibleSql } from "./notification-eligibility";
import { isNotSystemMessageSql } from "./system-message-sql";
import { channelReadableSql } from "./channel";
import { buildServerRailSnapshotStatements, projectServerRailSnapshot } from "./server-rail";
import { sortServerRailRows } from "../../../community/server-rail";

type CommunityServerRow = typeof communityServer.$inferSelect & {
  official: boolean;
};

function withDerivedOfficial<T extends { badge: unknown }>(row: T): T & { official: boolean } {
  if (!("badge" in row)) return row as T & { official: boolean };
  return {
    ...row,
    official: row.badge === "official",
  };
}

export async function createServer(
  db: Database,
  data: { name: string; description?: string; ownerId: string }
): Promise<{
  server: CommunityServerRow;
  ownerMember: {
    id: string;
    userId: string;
    joinedAt: string;
    userName: string;
    userImage: string | null;
    userAvatarVersion: number;
    userDiscriminator: string;
  };
}> {
  const id = nanoid();
  const publicCategoryId = nanoid();
  const privateCategoryId = nanoid();
  const privateChannelId = nanoid();
  const [serverRows, , , , , , memberRows] = await withUniqueDiscriminator(
    db,
    { id, name: data.name },
    (discriminator) => db.batch([
      db.insert(communityServer).values({
        id,
        name: data.name,
        discriminator,
        description: data.description ?? "",
        ownerId: data.ownerId,
      }).returning(),
      db.insert(communityCategory).values({
        id: publicCategoryId,
        serverId: id,
        name: "Public",
        position: 0,
        private: 0,
      }),
      db.insert(communityChannel).values({
        serverId: id,
        categoryId: publicCategoryId,
        name: "all",
        type: "text",
        position: 0,
      }),
      db.insert(communityCategory).values({
        id: privateCategoryId,
        serverId: id,
        name: "Private",
        position: 1,
        private: 1,
        creatorId: data.ownerId,
      }),
      db.insert(communityChannel).values({
        id: privateChannelId,
        serverId: id,
        categoryId: privateCategoryId,
        name: "room",
        type: "text",
        position: 0,
        creatorId: data.ownerId,
      }),
      db.insert(communityChannelMember).values({
        channelId: privateChannelId,
        userId: data.ownerId,
        relation: "access",
        source: "added",
        addedBy: data.ownerId,
      }),
      db.insert(communityServerMember).values({
        serverId: id,
        userId: data.ownerId,
        role: "owner",
      }).returning({
        id: communityServerMember.id,
        userId: communityServerMember.userId,
        joinedAt: communityServerMember.joinedAt,
      }),
    ]),
    ["community_server.name", "community_server.discriminator"],
  );
  const server = withDerivedOfficial(serverRows[0]!);
  const memberRow = memberRows[0]!;

  const [userRow] = await db
    .select({
      name: user.name,
      image: user.image,
      avatarVersion: user.avatarVersion,
      discriminator: user.discriminator,
    })
    .from(user)
    .where(eq(user.id, data.ownerId));

  return {
    server,
    ownerMember: {
      id: memberRow!.id,
      userId: memberRow!.userId,
      joinedAt: memberRow!.joinedAt,

      userName: userRow?.name ?? "",
      userImage: userRow?.image ?? null,
      userAvatarVersion: userRow?.avatarVersion ?? 0,

      userDiscriminator: userRow?.discriminator ?? "0000",
    },
  };
}

export async function getServer(db: Database, serverId: string) {
  const rows = await db
    .select()
    .from(communityServer)
    .where(eq(communityServer.id, serverId));
  return rows[0] ? withDerivedOfficial(rows[0]) : null;
}

export async function updateServer(
  db: Database,
  serverId: string,
  data: {
    name?: string;
    description?: string;
    invitePolicy?: string;
    privateChannelCreatePolicy?: string;
    defaultNotificationLevel?: string;
    theme?: string | null;
  }
) {
  const rows = await db
    .update(communityServer)
    .set(data)
    .where(eq(communityServer.id, serverId))
    .returning();
  return rows[0] ? withDerivedOfficial(rows[0]) : null;
}

export type TransferServerOwnershipResult =
  | {
      ok: true;
      server: CommunityServerRow;
      oldOwnerMember: { id: string; userId: string; role: string | null };
      newOwnerMember: { id: string; userId: string; role: string | null };
    }
  | {
      ok: false;
      reason: "not_found" | "not_owner" | "same_user" | "target_not_member" | "target_is_bot";
    };

export async function transferServerOwnership(
  db: Database,
  input: { serverId: string; currentOwnerId: string; targetUserId: string },
): Promise<TransferServerOwnershipResult> {
  if (input.targetUserId === input.currentOwnerId) {
    return { ok: false, reason: "same_user" };
  }
  const [serverRow, targetRows] = await Promise.all([
    getServer(db, input.serverId),
    db
      .select({
        memberId: communityServerMember.id,
        userId: communityServerMember.userId,
        role: communityServerMember.role,
        isBot: user.isBot,
      })
      .from(communityServerMember)
      .innerJoin(user, eq(user.id, communityServerMember.userId))
      .where(
        and(
          eq(communityServerMember.serverId, input.serverId),
          eq(communityServerMember.userId, input.targetUserId),
          isNull(user.deletedAt),
        ),
      )
      .limit(1),
  ]);
  if (!serverRow) return { ok: false, reason: "not_found" };
  if (serverRow.ownerId !== input.currentOwnerId) return { ok: false, reason: "not_owner" };
  const target = targetRows[0];
  if (!target) return { ok: false, reason: "target_not_member" };
  if (target.isBot) return { ok: false, reason: "target_is_bot" };

  // Execute owner_id CAS + both member role updates in ONE atomic batch so a
  // concurrent target leave/kick or owner transfer cannot leave split-brain roles.
  const [updatedServers, newOwnerRows, oldOwnerRows, currentServerRows] = (await db.batch([
    db
      .update(communityServer)
      .set({ ownerId: input.targetUserId })
      .where(
        and(
          eq(communityServer.id, input.serverId),
          eq(communityServer.ownerId, input.currentOwnerId),
          exists(
            db
              .select({ id: communityServerMember.id })
              .from(communityServerMember)
              .innerJoin(user, eq(user.id, communityServerMember.userId))
              .where(
                and(
                  eq(communityServerMember.serverId, input.serverId),
                  eq(communityServerMember.userId, input.targetUserId),
                  sql`+${user.isBot} = 0`,
                  sql`+${user.deletedAt} IS NULL`,
                ),
              ),
          ),
        ),
      )
      .returning(),
    db
      .update(communityServerMember)
      .set({ role: "owner" })
      .where(
        and(
          eq(communityServerMember.serverId, input.serverId),
          eq(communityServerMember.userId, input.targetUserId),
          exists(
            db
              .select({ id: communityServer.id })
              .from(communityServer)
              .where(
                and(
                  eq(communityServer.id, input.serverId),
                  eq(communityServer.ownerId, input.targetUserId),
                ),
              ),
          ),
        ),
      )
      .returning({
        id: communityServerMember.id,
        userId: communityServerMember.userId,
        role: communityServerMember.role,
      }),
    db
      .update(communityServerMember)
      .set({ role: "admin" })
      .where(
        and(
          eq(communityServerMember.serverId, input.serverId),
          eq(communityServerMember.userId, input.currentOwnerId),
          exists(
            db
              .select({ id: communityServer.id })
              .from(communityServer)
              .where(
                and(
                  eq(communityServer.id, input.serverId),
                  eq(communityServer.ownerId, input.targetUserId),
                ),
              ),
          ),
        ),
      )
      .returning({
        id: communityServerMember.id,
        userId: communityServerMember.userId,
        role: communityServerMember.role,
      }),
    db
      .select({ ownerId: communityServer.ownerId })
      .from(communityServer)
      .where(eq(communityServer.id, input.serverId))
      .limit(1),
  ] as any)) as [
    Array<typeof communityServer.$inferSelect>,
    Array<{ id: string; userId: string; role: string | null }>,
    Array<{ id: string; userId: string; role: string | null }>,
    Array<{ ownerId: string }>,
  ];

  const updatedServer = updatedServers[0];
  if (!updatedServer) {
    const currentServer = currentServerRows[0];
    if (!currentServer) return { ok: false, reason: "not_found" };
    if (currentServer.ownerId !== input.currentOwnerId) return { ok: false, reason: "not_owner" };
    return { ok: false, reason: "target_not_member" };
  }

  const newOwnerMember = newOwnerRows[0];
  const oldOwnerMember = oldOwnerRows[0];
  if (!newOwnerMember || !oldOwnerMember) {
    return { ok: false, reason: "target_not_member" };
  }
  return {
    ok: true,
    server: withDerivedOfficial(updatedServer),
    oldOwnerMember,
    newOwnerMember,
  };
}

export async function updateServerIconIfCurrent(
  db: Database,
  input: {
    serverId: string;
    expectedIcon: string | null;
    nextIcon: string;
  }
) {
  const rows = await db
    .update(communityServer)
    .set({ icon: input.nextIcon })
    .where(and(
      eq(communityServer.id, input.serverId),
      input.expectedIcon === null
        ? isNull(communityServer.icon)
        : eq(communityServer.icon, input.expectedIcon)
    ))
    .returning();
  return rows[0] ?? null;
}

function unreadRailMentionWhere(userId: string) {
  return and(
    eq(communityMention.userId, userId),
    UNREAD_MENTION_SQL,
    eq(communityMention.kind, MENTION_KIND.MENTION),
    isNull(communityMessage.deletedAt),
    isNotSystemMessageSql(communityMessage.type),
    sql`${communityMessage.seq} > MAX(COALESCE(${accountChannelCursor.readSeq}, 0), COALESCE(${accountChannelCursor.floorSeq}, 0))`,
    channelReadableSql(userId, {
      id: communityChannel.id,
      type: communityChannel.type,
      serverId: communityChannel.serverId,
      parentChannelId: communityChannel.parentChannelId,
      creatorId: communityChannel.creatorId,
    }),
    notificationEligibleSql(
      userId,
      {
        id: communityChannel.id,
        serverId: communityChannel.serverId,
        parentChannelId: communityChannel.parentChannelId,
        defaultNotificationLevel: communityChannel.defaultNotificationLevel,
        type: communityChannel.type,
      },
      { id: communityMessage.id },
    ),
  );
}

const USER_SERVER_SUMMARY_COLUMNS = {
  id: communityServer.id,
  name: communityServer.name,
  discriminator: communityServer.discriminator,
  description: communityServer.description,
  icon: communityServer.icon,
  badge: communityServer.badge,
  official: sql<boolean>`CASE WHEN ${communityServer.badge} = 'official' THEN 1 ELSE 0 END`
    .mapWith(Boolean)
    .as("official"),
  ownerId: communityServer.ownerId,
  invitePolicy: communityServer.invitePolicy,
  privateChannelCreatePolicy: communityServer.privateChannelCreatePolicy,
  defaultNotificationLevel: communityServer.defaultNotificationLevel,
  theme: communityServer.theme,
  createdAt: communityServer.createdAt,
  role: communityServerMember.role,
  memberId: sql<string>`${communityServerMember.id}`.as("member_id"),
};

export async function listUserServers(db: Database, userId: string) {
  // Subquery: unread mention count for this viewer, grouped by server.
  // Only kind='mention' counts toward the rail badge — replies live in the
  // For You feed but do not warrant a red number on the server icon.
  // Inner joins drop orphan rows. DM channels have no serverId, so their
  // mentions do not join an outer server rail row.
  const mentionCounts = db
    .select({
      serverId: communityChannel.serverId,
      mentions: count().as("mentions"),
    })
    .from(communityMention)
    .innerJoin(communityMessage, eq(communityMessage.id, communityMention.messageId))
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .leftJoin(
      accountChannelCursor,
      and(
        eq(accountChannelCursor.accountId, userId),
        eq(accountChannelCursor.channelId, communityChannel.id)
      )
    )
    .where(unreadRailMentionWhere(userId))
    .groupBy(communityChannel.serverId)
    .as("mention_counts");

  const serversQuery = db
    .select({
      ...USER_SERVER_SUMMARY_COLUMNS,
      // COALESCE has no ORM operator in this Drizzle version — the LEFT JOIN
      // yields NULL for servers with zero unread mentions. Wrap the aggregate
      // column with a narrow `sql` cast so the client always receives a
      // number, never NULL.
      mentions: sql<number>`COALESCE(${mentionCounts.mentions}, 0)`.mapWith(Number).as("mentions"),
    })
    .from(communityServer)
    .innerJoin(
      communityServerMember,
      and(
        eq(communityServerMember.serverId, communityServer.id),
        eq(communityServerMember.userId, userId)
      )
    )
    .leftJoin(mentionCounts, eq(mentionCounts.serverId, communityServer.id))
    .orderBy(asc(communityServerMember.joinedAt), asc(communityServer.id));
  return runServerRailSortedBatch(db, userId, serversQuery);
}

async function runServerRailSortedBatch<T extends { id: string }>(
  db: Database,
  userId: string,
  serversQuery: Parameters<typeof runBatch>[1][number] & PromiseLike<T[]>,
): Promise<T[]> {
  const [memberships, folders, items, rail] = buildServerRailSnapshotStatements(db, userId);
  const [rows, membershipRows, folderRows, itemRows, railRows] = await runBatch(db, [
    serversQuery,
    memberships,
    folders,
    items,
    rail,
  ]);
  return sortServerRailRows(
    projectServerRailSnapshot([membershipRows, folderRows, itemRows, railRows]),
    rows as T[],
  );
}

export function buildUserServerSummariesQuery(db: Database, userId: string) {
  return db
    .select(USER_SERVER_SUMMARY_COLUMNS)
    .from(communityServer)
    .innerJoin(
      communityServerMember,
      and(
        eq(communityServerMember.serverId, communityServer.id),
        eq(communityServerMember.userId, userId),
      ),
    )
    .orderBy(asc(communityServerMember.joinedAt), asc(communityServer.id));
}

export function buildUserServerSummariesByIdsQuery(
  db: Database,
  userId: string,
  uniqueIds: readonly string[],
) {
  return db
    .select(USER_SERVER_SUMMARY_COLUMNS)
    .from(communityServer)
    .innerJoin(
      communityServerMember,
      and(
        eq(communityServerMember.serverId, communityServer.id),
        eq(communityServerMember.userId, userId),
      ),
    )
    .where(inArray(communityServer.id, jsonTextSet(db, uniqueIds)));
}

export async function listUserServerSummariesByIds(
  db: Database,
  userId: string,
  serverIds: readonly string[],
) {
  const uniqueIds = [...new Set(serverIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return [];
  return runServerRailSortedBatch(
    db,
    userId,
    buildUserServerSummariesByIdsQuery(db, userId, uniqueIds),
  );
}

/**
 * Exact per-channel evidence behind the human server-rail mention aggregate.
 * Keep this separate from `listUserServers` so the bot payload remains byte
 * compatible while the human API can expose absorption fences.
 */
export async function listUnreadMentionSources(db: Database, userId: string) {
  return db
    .select({
      serverId: communityChannel.serverId,
      channelId: communityChannel.id,
      count: count().as("count"),
      lastSeq: sql<number>`MAX(${communityMessage.seq})`.mapWith(Number),
    })
    .from(communityMention)
    .innerJoin(communityMessage, eq(communityMessage.id, communityMention.messageId))
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .leftJoin(
      accountChannelCursor,
      and(
        eq(accountChannelCursor.accountId, userId),
        eq(accountChannelCursor.channelId, communityChannel.id),
      ),
    )
    .where(unreadRailMentionWhere(userId))
    .groupBy(communityChannel.serverId, communityChannel.id)
}

/**
 * Resolve a server by unique handle, scoped to servers
 * `userId` is a member of.
 * Returns an ARRAY — the caller decides what "ambiguous" means (0 = not
 * found/not a member, 1 = resolved). Bare names are not an address.
 */
export async function resolveServerByNameForMember(
  db: Database,
  userId: string,
  handleRef: string
) {
  const handle = parseNameAndTag(handleRef);
  if (handle) {
    return db
      .select({
        id: communityServer.id,
        name: communityServer.name,
        discriminator: communityServer.discriminator,
      })
      .from(communityServer)
      .innerJoin(
        communityServerMember,
        and(
          eq(communityServerMember.serverId, communityServer.id),
          eq(communityServerMember.userId, userId)
        )
      )
      .where(
        and(
          sql`${communityServer.name} COLLATE NOCASE = ${handle.name}`,
          eq(communityServer.discriminator, handle.discriminator)
        )
      );
  }

  return [];
}

export async function getServersByIds(db: Database, serverIds: string[]) {
  const rows = await queryInChunks(serverIds, D1_MAX_IN_PARAMS, (ids) =>
    db.select().from(communityServer).where(inArray(communityServer.id, ids))
  );
  return rows.map(withDerivedOfficial);
}

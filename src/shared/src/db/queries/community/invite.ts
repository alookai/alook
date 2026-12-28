import { and, eq, exists, gt, isNull, lt, notExists, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { CommunityResourceProfileSchema } from "../../../community/profile-resource";
import {
  communityServerBan,
  communityServerInvite,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { recordInvitedHumanJoinedStatement } from "./funnel-analytics";

const InviteJoinerProfileSchema = CommunityResourceProfileSchema.pick({
  name: true,
  discriminator: true,
  avatarVersion: true,
});

export async function createInvite(
  db: Database,
  data: {
    serverId: string;
    createdBy: string;
    maxUses?: number;
    expiresAt?: string;
    maxActive?: number;
  }
) {
  if (data.maxActive !== undefined) {
    const id = nanoid();
    const token = nanoid(10);
    const createdAt = new Date().toISOString();
    const rows = await db
      .insert(communityServerInvite)
      .select(
        db
          .select({
            id: sql<string>`${id}`.as("id"),
            serverId: sql<string>`${data.serverId}`.as("server_id"),
            createdBy: sql<string>`${data.createdBy}`.as("created_by"),
            token: sql<string>`${token}`.as("token"),
            maxUses: sql<number | null>`${data.maxUses ?? null}`.as("max_uses"),
            uses: sql<number>`0`.as("uses"),
            expiresAt: sql<string | null>`${data.expiresAt ?? null}`.as("expires_at"),
            createdAt: sql<string>`${createdAt}`.as("created_at"),
          })
          .from(sql`(select 1)`)
          .where(
            lt(
              sql<number>`(
                select count(*)
                from ${communityServerInvite}
                where ${communityServerInvite.serverId} = ${data.serverId}
              )`,
              data.maxActive,
            ),
          ),
      )
      .returning();
    return rows[0] ?? null;
  }

  const rows = await db
    .insert(communityServerInvite)
    .values({
      serverId: data.serverId,
      createdBy: data.createdBy,
      maxUses: data.maxUses ?? null,
      expiresAt: data.expiresAt ?? null,
    })
    .returning();
  return rows[0] ?? null;
}

export async function getInviteByToken(db: Database, token: string) {
  const rows = await db
    .select()
    .from(communityServerInvite)
    .where(eq(communityServerInvite.token, token));
  return rows[0] ?? null;
}

export async function revokeInvite(db: Database, inviteId: string) {
  const rows = await db
    .delete(communityServerInvite)
    .where(eq(communityServerInvite.id, inviteId))
    .returning();
  return rows[0]!;
}

export async function useInvite(
  db: Database,
  token: string,
  userId: string,
  options?: { ownerUserId?: string },
) {

  const invites = await db
    .select()
    .from(communityServerInvite)
    .where(eq(communityServerInvite.token, token));

  const invite = invites[0];
  if (!invite) return null;

  const now = new Date().toISOString();
  if (invite.expiresAt && invite.expiresAt <= now) {
    return null;
  }

  if (invite.maxUses !== null && (invite.uses ?? 0) >= invite.maxUses) {
    return null;
  }

  const userRows = await db
    .select({
      name: user.name,
      image: user.image,
      avatarVersion: user.avatarVersion,
      discriminator: user.discriminator,
    })
    .from(user)
    .where(eq(user.id, userId));
  const userRow = userRows[0];

  if (!userRow) return null;
  InviteJoinerProfileSchema.parse({
    name: userRow.name, discriminator: userRow.discriminator, avatarVersion: userRow.avatarVersion,
  });

  // Consume capacity and create membership in one D1 batch. The INSERT itself
  // re-checks expiry/quota inside the write transaction, so two users racing
  // for the last use cannot both join, and uses ON CONFLICT DO NOTHING so an
  // already-present member (or concurrent same-user race) is a clean no-op
  // instead of a SQLITE_CONSTRAINT_UNIQUE error. Both incrementUse and
  // recordJoin are gated on this request's freshly-minted member id, so a
  // zero-row INSERT cannot burn a use or record a funnel event. A final
  // indexed checkExistingMember read in the same batch distinguishes
  // `{ alreadyMember: true }` from `null` (expired/maxed/banned).
  const memberId = nanoid();
  const joinedAt = now;
  const ownerUserId = options?.ownerUserId;
  const banUserPredicate =
    ownerUserId && ownerUserId !== userId
      ? or(
          eq(communityServerBan.userId, userId),
          eq(communityServerBan.userId, ownerUserId),
        )
      : eq(communityServerBan.userId, userId);

  const ownerMemberGuard =
    ownerUserId && ownerUserId !== userId
      ? exists(
          db
            .select({ id: communityServerMember.id })
            .from(communityServerMember)
            .where(
              and(
                eq(communityServerMember.serverId, communityServerInvite.serverId),
                eq(communityServerMember.userId, ownerUserId),
              ),
            ),
        )
      : undefined;

  const ownerPrefSql = (
    col: "allow_bot_in_private_without_owner" | "hide_my_bots",
    fallback: 0 | 1,
  ) =>
    ownerUserId && ownerUserId !== userId
      ? sql<number>`COALESCE((
          SELECT ${sql.raw(col)}
          FROM community_server_member
          WHERE server_id = ${communityServerInvite.serverId}
            AND user_id = ${ownerUserId}
        ), ${fallback})`.as(col)
      : sql<number>`${fallback}`.as(col);

  const ownerBotAccessModeSql =
    ownerUserId && ownerUserId !== userId
      ? sql<string>`COALESCE((
          SELECT bot_access_mode
          FROM community_server_member
          WHERE server_id = ${communityServerInvite.serverId}
            AND user_id = ${ownerUserId}
        ), 'read_write')`.as("bot_access_mode")
      : sql<string>`'read_write'`.as("bot_access_mode");

  const insertMember = db
    .insert(communityServerMember)
    .select(
      db
        .select({
          id: sql<string>`${memberId}`.as("id"),
          serverId: communityServerInvite.serverId,
          userId: sql<string>`${userId}`.as("user_id"),
          role: sql<string>`${"member"}`.as("role"),
          joinedAt: sql<string>`${joinedAt}`.as("joined_at"),
          allowBotInPrivateWithoutOwner: ownerPrefSql("allow_bot_in_private_without_owner", 0),
          hideMyBots: ownerPrefSql("hide_my_bots", 1),
          botAccessMode: ownerBotAccessModeSql,
        })
        .from(communityServerInvite)
        .where(
          and(
            eq(communityServerInvite.id, invite.id),
            ...(ownerMemberGuard ? [ownerMemberGuard] : []),
            notExists(
              db
                .select({ userId: communityServerBan.userId })
                .from(communityServerBan)
                .where(
                  and(
                    eq(communityServerBan.serverId, communityServerInvite.serverId),
                    banUserPredicate,
                  ),
                ),
            ),
            or(
              isNull(communityServerInvite.expiresAt),
              gt(communityServerInvite.expiresAt, now),
            ),
            or(
              isNull(communityServerInvite.maxUses),
              lt(
                sql<number>`coalesce(${communityServerInvite.uses}, 0)`,
                communityServerInvite.maxUses,
              ),
            ),
          ),
        ),
    )
    .onConflictDoNothing({
      target: [communityServerMember.serverId, communityServerMember.userId],
    })
    .returning();
  const incrementUse = db
    .update(communityServerInvite)
    .set({ uses: sql`coalesce(${communityServerInvite.uses}, 0) + 1` })
    .where(
      and(
        eq(communityServerInvite.id, invite.id),
        exists(
          db
            .select({ id: communityServerMember.id })
            .from(communityServerMember)
            .where(eq(communityServerMember.id, memberId)),
        ),
      ),
    );
  const recordJoin = invite.createdBy
    ? recordInvitedHumanJoinedStatement(db, {
        ownerUserId: invite.createdBy,
        membershipId: memberId,
        invitedUserId: userId,
        now,
      })
    : null;
  const checkExistingMember = db
    .select({ id: communityServerMember.id })
    .from(communityServerMember)
    .where(
      and(
        eq(communityServerMember.serverId, invite.serverId),
        eq(communityServerMember.userId, userId),
      ),
    )
    .limit(1);
  const statements = recordJoin
    ? [insertMember, incrementUse, recordJoin, checkExistingMember]
    : [insertMember, incrementUse, checkExistingMember];
  const batchResults = (await db.batch(statements as any)) as any[];
  const insertedMember = (batchResults[0] as Array<typeof communityServerMember.$inferSelect>)[0];
  if (!insertedMember) {
    const existingRows = batchResults[statements.length - 1] as Array<{ id: string }> | undefined;
    if (existingRows && existingRows.length > 0) {
      return { alreadyMember: true as const };
    }
    return null;
  }

  return {
    invite,
    member: {
      ...insertedMember,
      userName: userRow.name,
      userImage: userRow.image,
      userAvatarVersion: userRow.avatarVersion,
      discriminator: userRow.discriminator,
    },
  };
}

export async function listServerInvites(db: Database, serverId: string) {
  return db
    .select({
      id: communityServerInvite.id,
      serverId: communityServerInvite.serverId,
      token: communityServerInvite.token,
      maxUses: communityServerInvite.maxUses,
      uses: communityServerInvite.uses,
      expiresAt: communityServerInvite.expiresAt,
      createdAt: communityServerInvite.createdAt,
      creatorId: user.id,
      creatorName: user.name,
      creatorEmail: user.email,
      creatorImage: user.image,
      creatorAvatarVersion: user.avatarVersion,
    })
    .from(communityServerInvite)
    .leftJoin(user, eq(user.id, communityServerInvite.createdBy))
    .where(eq(communityServerInvite.serverId, serverId));
}

export async function listServerManagerUserIds(db: Database, serverId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: communityServerMember.userId })
    .from(communityServerMember)
    .where(
      and(
        eq(communityServerMember.serverId, serverId),
        or(
          eq(communityServerMember.role, "owner"),
          eq(communityServerMember.role, "admin"),
        )!,
      ),
    );
  return rows.map((row) => row.userId);
}

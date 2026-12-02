import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
  communityChannel,
  communityChannelMember,
} from "../../community-schema";
import { user } from "../../schema";
import {
  GROUP_DM_ID_ALPHABET,
  GROUP_DM_ID_LENGTH,
  MAX_GROUP_DM_MEMBERS,
  PARTICIPANT_SOURCE,
} from "../../../constants/community";
import { compareAsciiSqliteBinary } from "../../../lib/sqlite-binary";
import { isUniqueConstraintError } from "../../../utils/db-errors";
import type { Database } from "../../index";
import { jsonTextSet } from "../_json-set";

export function generateGroupDmId(): string {
  const bytes = new Uint8Array(GROUP_DM_ID_LENGTH);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < GROUP_DM_ID_LENGTH; i++) {
    out += GROUP_DM_ID_ALPHABET[bytes[i]! % GROUP_DM_ID_ALPHABET.length]!;
  }
  return out;
}

export async function createGroupDM(
  db: Database,
  data: {
    creatorId: string;
    memberIds: string[];
    name?: string | null;
    idGenerator?: () => string;
  },
) {
  const allMemberIds = [
    data.creatorId,
    ...new Set(data.memberIds.filter((uid) => uid !== data.creatorId)),
  ];
  if (allMemberIds.length < 2 || allMemberIds.length > MAX_GROUP_DM_MEMBERS) {
    throw new Error(`group_dm requires 2..${MAX_GROUP_DM_MEMBERS} members`);
  }

  const nextId = data.idGenerator ?? generateGroupDmId;
  const now = new Date().toISOString();
  const normalizedName = data.name ?? null;

  for (let attempt = 0; attempt < 5; attempt++) {
    const id = nextId();
    const insertChannel = db
      .insert(communityChannel)
      .values({
        id,
        serverId: null,
        categoryId: null,
        name: normalizedName,
        type: "group_dm",
        topic: "",
        position: 0,
        parentChannelId: null,
        creatorId: data.creatorId,
        messageCount: 0,
        archived: 0,
        parentMessageId: null,
        lastMessageAt: null,
        createdAt: now,
      })
      .returning();

    const insertMembers = db.insert(communityChannelMember).values(
      allMemberIds.map((userId) => ({
        id: nanoid(),
        channelId: id,
        userId,
        relation: "access",
        source: PARTICIPANT_SOURCE.ADDED,
        addedBy: data.creatorId,
        addedAt: now,
      })),
    );

    try {
      const [inserted] = await db.batch([insertChannel, insertMembers] as any);
      if (Array.isArray(inserted) && inserted[0]) {
        return inserted[0] as typeof communityChannel.$inferSelect;
      }
    } catch (err) {
      if (isUniqueConstraintError(err) && attempt < 4) continue;
      throw err;
    }
  }
  throw new Error("failed to allocate unique group_dm id after retries");
}

export async function getGroupDM(db: Database, channelId: string) {
  const rows = await db
    .select()
    .from(communityChannel)
    .where(and(eq(communityChannel.id, channelId), eq(communityChannel.type, "group_dm")))
    .limit(1);
  return rows[0] ?? null;
}

export async function addGroupDmMembers(
  db: Database,
  data: {
    channelId: string;
    inviterId: string;
    userIds: string[];
  },
): Promise<{
  addedUserIds: string[];
  alreadyMemberIds: string[];
  fullUserIds: string[];
  memberCount: number;
}> {
  const uniqueIds = [...new Set(data.userIds.filter(Boolean))];
  if (uniqueIds.length === 0) {
    const current = await listGroupDmAccessMemberIds(db, data.channelId);
    return { addedUserIds: [], alreadyMemberIds: [], fullUserIds: [], memberCount: current.length };
  }

  const now = new Date().toISOString();
  const statements = uniqueIds.map((targetUserId) =>
    db
      .insert(communityChannelMember)
      .select(
        db
          .select({
            id: sql<string>`${nanoid()}`.as("id"),
            channelId: sql<string>`${data.channelId}`.as("channel_id"),
            userId: sql<string>`${targetUserId}`.as("user_id"),
            relation: sql<string>`'access'`.as("relation"),
            source: sql<string>`${PARTICIPANT_SOURCE.ADDED}`.as("source"),
            addedBy: sql<string>`${data.inviterId}`.as("added_by"),
            addedAt: sql<string>`${now}`.as("added_at"),
          })
          .from(sql`(SELECT 1)`)
          .where(sql`
            EXISTS (
              SELECT 1 FROM ${communityChannel}
              WHERE ${communityChannel.id} = ${data.channelId}
                AND ${communityChannel.type} = 'group_dm'
            )
            AND (
              SELECT COUNT(*) FROM ${communityChannelMember}
              WHERE ${communityChannelMember.channelId} = ${data.channelId}
                AND ${communityChannelMember.relation} = 'access'
            ) < ${MAX_GROUP_DM_MEMBERS}
            AND NOT EXISTS (
              SELECT 1 FROM ${communityChannelMember}
              WHERE ${communityChannelMember.channelId} = ${data.channelId}
                AND ${communityChannelMember.userId} = ${targetUserId}
                AND ${communityChannelMember.relation} = 'access'
            )
          `),
      )
      .returning({ userId: communityChannelMember.userId }),
  );

  const batchResults = (await db.batch(statements as any)) as Array<Array<{ userId: string }>>;
  const addedSet = new Set<string>();
  for (const res of batchResults) {
    if (Array.isArray(res) && res[0]?.userId) {
      addedSet.add(res[0].userId);
    }
  }

  const currentMembers = await listGroupDmAccessMemberIds(db, data.channelId);
  const currentSet = new Set(currentMembers);
  const addedUserIds: string[] = [];
  const alreadyMemberIds: string[] = [];
  const fullUserIds: string[] = [];

  for (const uid of uniqueIds) {
    if (addedSet.has(uid)) addedUserIds.push(uid);
    else if (currentSet.has(uid)) alreadyMemberIds.push(uid);
    else fullUserIds.push(uid);
  }

  return {
    addedUserIds,
    alreadyMemberIds,
    fullUserIds,
    memberCount: currentMembers.length,
  };
}

export async function listGroupDmAccessMemberIds(
  db: Database,
  channelId: string,
): Promise<string[]> {
  const rows = await db
    .select({ userId: communityChannelMember.userId })
    .from(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, channelId),
        eq(communityChannelMember.relation, "access"),
      ),
    );
  return rows.map((r) => r.userId);
}

export async function listGroupDmMembersWithMeta(
  db: Database,
  channelId: string,
) {
  const rows = await db
    .select({
      memberRowId: communityChannelMember.id,
      channelId: communityChannelMember.channelId,
      userId: communityChannelMember.userId,
      source: communityChannelMember.source,
      addedBy: communityChannelMember.addedBy,
      addedAt: communityChannelMember.addedAt,
      name: user.name,
      discriminator: user.discriminator,
      image: user.image,
      avatarVersion: user.avatarVersion,
      isBot: user.isBot,
      ownerUserId: user.ownerUserId,
    })
    .from(communityChannelMember)
    .crossJoin(user)
    .where(
      and(
        eq(communityChannelMember.channelId, channelId),
        eq(communityChannelMember.relation, "access"),
        eq(user.id, communityChannelMember.userId),
        isNull(user.deletedAt),
      ),
    );
  return rows.sort(
    (a, b) => a.addedAt.localeCompare(b.addedAt) || compareAsciiSqliteBinary(a.memberRowId, b.memberRowId),
  );
}

export async function findGroupDmMembersByHandles(
  db: Database,
  channelId: string,
  handles: ReadonlyArray<{ name: string; discriminator: string }>,
): Promise<Array<{ userId: string; userName: string; discriminator: string }>> {
  if (handles.length === 0) return [];
  const members = await listGroupDmMembersWithMeta(db, channelId);
  const handleSet = new Set(
    handles.map((h) => `${h.name.toLowerCase()}#${h.discriminator}`),
  );
  const matched: Array<{ userId: string; userName: string; discriminator: string }> = [];
  for (const m of members) {
    if (!m.name || !m.discriminator) continue;
    if (handleSet.has(`${m.name.toLowerCase()}#${m.discriminator}`)) {
      matched.push({ userId: m.userId, userName: m.name, discriminator: m.discriminator });
    }
  }
  return matched;
}

export async function listGroupDmChannelIdsForUser(
  db: Database,
  userId: string,
  opts?: { includeThreads?: boolean },
): Promise<string[]> {
  const topRows = await db
    .select({ channelId: communityChannelMember.channelId })
    .from(communityChannelMember)
    .crossJoin(communityChannel)
    .where(
      and(
        eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, "access"),
        eq(communityChannel.id, communityChannelMember.channelId),
        eq(communityChannel.type, "group_dm"),
      ),
    );
  const topIds = topRows.map((r) => r.channelId);
  if (!opts?.includeThreads || topIds.length === 0) return topIds;

  const threadRows = await db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(
      and(
        inArray(communityChannel.parentChannelId, jsonTextSet(db, topIds)),
        eq(communityChannel.type, "thread"),
      ),
    );
  return [...topIds, ...threadRows.map((r) => r.id)];
}

export async function listGroupDMs(db: Database, userId: string) {
  const channelRows = await db
    .select({
      channel: communityChannel,
    })
    .from(communityChannelMember)
    .crossJoin(communityChannel)
    .where(
      and(
        eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, "access"),
        eq(communityChannel.id, communityChannelMember.channelId),
        eq(communityChannel.type, "group_dm"),
      ),
    );

  const channels = channelRows
    .map((r) => r.channel)
    .filter((ch): ch is NonNullable<typeof ch> => ch !== null);
  if (channels.length === 0) return [];

  const groupIds = channels.map((ch) => ch.id);
  const memberRows = await db
    .select({
      memberRowId: communityChannelMember.id,
      channelId: communityChannelMember.channelId,
      addedAt: communityChannelMember.addedAt,
      userId: user.id,
      name: user.name,
      discriminator: user.discriminator,
      image: user.image,
      avatarVersion: user.avatarVersion,
      isBot: user.isBot,
      ownerUserId: user.ownerUserId,
    })
    .from(communityChannelMember)
    .crossJoin(user)
    .where(
      and(
        inArray(communityChannelMember.channelId, jsonTextSet(db, groupIds)),
        eq(communityChannelMember.relation, "access"),
        eq(user.id, communityChannelMember.userId),
        isNull(user.deletedAt),
      ),
    );

  const membersByGroup = new Map<string, typeof memberRows>();
  for (const row of memberRows) {
    let bucket = membersByGroup.get(row.channelId);
    if (!bucket) {
      bucket = [];
      membersByGroup.set(row.channelId, bucket);
    }
    bucket.push(row);
  }

  for (const bucket of membersByGroup.values()) {
    bucket.sort(
      (a, b) => a.addedAt.localeCompare(b.addedAt) || compareAsciiSqliteBinary(a.memberRowId, b.memberRowId),
    );
  }

  return channels
    .map((channel) => {
      const members = membersByGroup.get(channel.id) ?? [];
      return {
        id: channel.id,
        channel,
        memberCount: members.length,
        memberPreviews: members.slice(0, 4),
        lastMessageAt: channel.lastMessageAt,
        createdAt: channel.createdAt,
      };
    })
    .sort((a, b) => {
      const aTime = a.lastMessageAt ?? a.createdAt;
      const bTime = b.lastMessageAt ?? b.createdAt;
      return bTime.localeCompare(aTime) || compareAsciiSqliteBinary(a.id, b.id);
    });
}

export async function leaveOrRemoveGroupDmMember(
  db: Database,
  data: {
    channelId: string;
    targetUserId: string;
    requireSurvivingHuman: boolean;
  },
): Promise<
  | { status: "removed"; newCreatorId: string | null }
  | { status: "last-human" }
  | { status: "not-found" }
> {
  const { channelId, targetUserId, requireSurvivingHuman } = data;
  const survivingHumanGuard = requireSurvivingHuman
    ? sql<boolean>`EXISTS (
        SELECT 1
        FROM ${communityChannelMember} AS surviving_member
        CROSS JOIN ${user} AS surviving_user
        WHERE surviving_member.channel_id = ${channelId}
          AND surviving_member.relation = 'access'
          AND surviving_member.user_id != ${targetUserId}
          AND surviving_user.id = surviving_member.user_id
          AND surviving_user.isBot = 0
          AND surviving_user.deletedAt IS NULL
      )`
    : undefined;

  const successorSql = sql<string>`(
    SELECT handoff_member.user_id
    FROM ${communityChannelMember} AS handoff_member
    CROSS JOIN ${user} AS handoff_user
    WHERE handoff_member.channel_id = ${communityChannel.id}
      AND handoff_member.relation = 'access'
      AND handoff_member.user_id != ${targetUserId}
      AND handoff_user.id = handoff_member.user_id
      AND handoff_user.isBot = 0
      AND handoff_user.deletedAt IS NULL
    ORDER BY handoff_member.added_at ASC, handoff_member.id ASC
    LIMIT 1
  )`;

  const handoffCreator = db
    .update(communityChannel)
    .set({ creatorId: successorSql })
    .where(
      and(
        eq(communityChannel.id, channelId),
        eq(communityChannel.type, "group_dm"),
        eq(communityChannel.creatorId, targetUserId),
        ...(survivingHumanGuard ? [survivingHumanGuard] : []),
      ),
    )
    .returning({ creatorId: communityChannel.creatorId });

  const removeAccess = db
    .delete(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, channelId),
        eq(communityChannelMember.userId, targetUserId),
        eq(communityChannelMember.relation, "access"),
        ...(survivingHumanGuard ? [survivingHumanGuard] : []),
      ),
    )
    .returning({ id: communityChannelMember.id });

  const childIds = db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(eq(communityChannel.parentChannelId, channelId));

  const removeChildParticipants = db
    .delete(communityChannelMember)
    .where(
      and(
        inArray(communityChannelMember.channelId, childIds),
        eq(communityChannelMember.userId, targetUserId),
        eq(communityChannelMember.relation, "notify"),
        ...(survivingHumanGuard ? [survivingHumanGuard] : []),
      ),
    );

  const [handoffRows, removedRows] = (await db.batch([
    handoffCreator,
    removeAccess,
    removeChildParticipants,
  ] as any)) as [Array<{ creatorId: string | null }>, Array<{ id: string }>, unknown];

  if (removedRows.length > 0) {
    return {
      status: "removed",
      newCreatorId: handoffRows[0]?.creatorId ?? null,
    };
  }

  if (requireSurvivingHuman) {
    const stillMember = await db
      .select({ id: communityChannelMember.id })
      .from(communityChannelMember)
      .where(
        and(
          eq(communityChannelMember.channelId, channelId),
          eq(communityChannelMember.userId, targetUserId),
          eq(communityChannelMember.relation, "access"),
        ),
      )
      .limit(1);
    if (stillMember.length > 0) return { status: "last-human" };
  }

  return { status: "not-found" };
}

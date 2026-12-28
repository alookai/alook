import { and, eq, inArray, isNull, sql, type SQLWrapper } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { nanoid } from "nanoid";
import {
  communityChannel,
  communityChannelMember,
  communityUserProfile,
} from "../../community-schema";
import { upsertParticipatingCursorsBuilder } from "../../../community/kernel/cursor";
import { user } from "../../schema";
import {
  GROUP_DM_ID_ALPHABET,
  GROUP_DM_ID_LENGTH,
  MAX_GROUP_DM_MEMBERS,
  PARTICIPANT_SOURCE,
} from "../../../constants/community";
import { compareAsciiSqliteBinary } from "../../../lib/sqlite-binary";
import { isUniqueConstraintError } from "../../../lib/db-errors";
import type { Database } from "../..";
import { runBatch, type BatchPlan, type BatchPlanResults } from "../../batch";
import { jsonTextSet } from "../json-set";
import { chunk, maxRowsPerInsert } from "../chunk";
import { CHANNEL_COLUMNS, listChannelMemberUserIds, type CommunityChannelRow } from "./channel";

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

    const memberRows = allMemberIds.map((userId) => ({
      id: nanoid(),
      channelId: id,
      userId,
      relation: "access",
      source: PARTICIPANT_SOURCE.ADDED,
      addedBy: data.creatorId,
      addedAt: now,
    }));
    const insertMemberBatches = chunk(memberRows, maxRowsPerInsert(8)).map((batch) =>
      db.insert(communityChannelMember).values(batch),
    );

    try {
      const [inserted] = await db.batch([
        insertChannel,
        ...insertMemberBatches,
        upsertParticipatingCursorsBuilder(db, id, allMemberIds),
      ] as any);
      if (Array.isArray(inserted) && inserted[0]) {
        return inserted[0] as CommunityChannelRow;
      }
    } catch (err) {
      if (isUniqueConstraintError(err) && attempt < 4) continue;
      throw err;
    }
  }
  throw new Error("failed to allocate unique group_dm id after retries");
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
    const current = await listChannelMemberUserIds(db, data.channelId);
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

  const batchResults = (await db.batch([
    ...statements,
    upsertParticipatingCursorsBuilder(db, data.channelId, uniqueIds, {
      floorToCurrentHead: true,
      requireAccessRelation: true,
    }),
  ] as any)) as Array<Array<{ userId: string }>>;
  const addedSet = new Set<string>();
  for (const res of batchResults.slice(0, statements.length)) {
    if (Array.isArray(res) && res[0]?.userId) {
      addedSet.add(res[0].userId);
    }
  }

  const currentMembers = await listChannelMemberUserIds(db, data.channelId);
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
      statusEmoji: communityUserProfile.statusEmoji,
      statusText: communityUserProfile.statusText,
    })
    .from(communityChannelMember)
    .crossJoin(user)
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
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

export async function listGroupDmChannelIdsForUsers(
  db: Database,
  userIds: readonly string[],
): Promise<Map<string, string[]>> {
  const uniqueIds = [...new Set(userIds.filter((id) => id.length > 0))];
  const byUser = new Map<string, string[]>();
  if (uniqueIds.length === 0) return byUser;
  const rows = await db
    .select({
      userId: communityChannelMember.userId,
      channelId: communityChannelMember.channelId,
    })
    .from(communityChannelMember)
    .crossJoin(communityChannel)
    .where(
      and(
        uniqueIds.length === 1
          ? eq(communityChannelMember.userId, uniqueIds[0]!)
          : inArray(communityChannelMember.userId, jsonTextSet(db, uniqueIds)),
        eq(communityChannelMember.relation, "access"),
        eq(communityChannel.id, communityChannelMember.channelId),
        eq(communityChannel.type, "group_dm"),
      ),
    );
  for (const row of rows) {
    const list = byUser.get(row.userId);
    if (list) list.push(row.channelId);
    else byUser.set(row.userId, [row.channelId]);
  }
  return byUser;
}

export async function listGroupDmChannelIdsForUser(
  db: Database,
  userId: string,
): Promise<string[]> {
  return (await listGroupDmChannelIdsForUsers(db, [userId])).get(userId) ?? [];
}

type GroupDmChannelRow = CommunityChannelRow;
type GroupDmMemberSummaryRow = {
  memberRowId: string;
  channelId: string;
  addedAt: string;
  userId: string;
  name: string;
  discriminator: string;
  image: string | null;
  avatarVersion: number;
  isBot: boolean;
  ownerUserId: string | null;
  statusEmoji: string | null;
  statusText: string | null;
};
type GroupDmSummary = {
  id: string;
  channel: GroupDmChannelRow;
  memberCount: number;
  memberPreviews: GroupDmMemberSummaryRow[];
  lastMessageAt: string | null;
  createdAt: string;
};
type GroupDmBatchInput = {
  channelIds: readonly string[];
  channelsQuery?: BatchItem<"sqlite"> & PromiseLike<GroupDmChannelRow[]>;
};

function foldGroupDmSummaries(
  resolvedChannels: GroupDmChannelRow[],
  memberRows: GroupDmMemberSummaryRow[],
): GroupDmSummary[] {
  if (resolvedChannels.length === 0) return [];

  const membersByGroup = new Map<string, GroupDmMemberSummaryRow[]>();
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

  return resolvedChannels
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

function hydrateGroupDmSummaries(
  db: Database,
  channels: GroupDmChannelRow[],
  batchInput: GroupDmBatchInput,
  plan: BatchPlan,
): (res: BatchPlanResults) => GroupDmSummary[];
function hydrateGroupDmSummaries(
  db: Database,
  channels: GroupDmChannelRow[],
  batchInput?: GroupDmBatchInput,
): Promise<GroupDmSummary[]>;
function hydrateGroupDmSummaries(
  db: Database,
  channels: GroupDmChannelRow[],
  batchInput?: GroupDmBatchInput,
  plan?: BatchPlan,
): Promise<GroupDmSummary[]> | ((res: BatchPlanResults) => GroupDmSummary[]) {
  const groupIds = batchInput ? batchInput.channelIds : channels.map((ch) => ch.id);
  if (groupIds.length === 0) return plan ? () => [] : Promise.resolve([]);

  const memberQuery = db
    .select({
      memberRowId: sql<string>`${communityChannelMember.id}`.as("member_row_id"),
      channelId: communityChannelMember.channelId,
      addedAt: communityChannelMember.addedAt,
      userId: sql<string>`${user.id}`.as("user_id"),
      name: user.name,
      discriminator: user.discriminator,
      image: user.image,
      avatarVersion: user.avatarVersion,
      isBot: user.isBot,
      ownerUserId: user.ownerUserId,
      statusEmoji: communityUserProfile.statusEmoji,
      statusText: communityUserProfile.statusText,
    })
    .from(communityChannelMember)
    .crossJoin(user)
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
    .where(
      and(
        inArray(communityChannelMember.channelId, jsonTextSet(db, groupIds)),
        eq(communityChannelMember.relation, "access"),
        eq(user.id, communityChannelMember.userId),
        isNull(user.deletedAt),
      ),
    );
  if (plan) {
    const chSlot = batchInput?.channelsQuery ? plan.add(batchInput.channelsQuery) : null;
    const memSlot = plan.add(memberQuery);
    return (res) => foldGroupDmSummaries(chSlot ? res.get(chSlot) : channels, res.get(memSlot));
  }
  return (async () => {
    const [resolvedChannels, memberRows] = batchInput?.channelsQuery
      ? ((await runBatch(db, [batchInput.channelsQuery, memberQuery])) as [
          GroupDmChannelRow[],
          GroupDmMemberSummaryRow[],
        ])
      : [channels, await memberQuery];
    return foldGroupDmSummaries(resolvedChannels, memberRows);
  })();
}

export function listGroupDmSummariesByChannelIds(
  db: Database,
  channelIds: string[],
  opts: { plan: BatchPlan; prefetchedChannels?: ReadonlyMap<string, CommunityChannelRow> },
): (res: BatchPlanResults) => GroupDmSummary[];
export function listGroupDmSummariesByChannelIds(
  db: Database,
  channelIds: string[],
): Promise<GroupDmSummary[]>;
export function listGroupDmSummariesByChannelIds(
  db: Database,
  channelIds: string[],
  opts?: { plan?: BatchPlan; prefetchedChannels?: ReadonlyMap<string, CommunityChannelRow> },
): Promise<GroupDmSummary[]> | ((res: BatchPlanResults) => GroupDmSummary[]) {
  const uniqueIds = [...new Set(channelIds)];
  if (uniqueIds.length === 0) return opts?.plan ? () => [] : Promise.resolve([]);
  const prefetched = opts?.prefetchedChannels
    ? uniqueIds.flatMap((id) => {
        const ch = opts.prefetchedChannels!.get(id);
        return ch && ch.type === "group_dm" ? [ch] : [];
      })
    : [];
  const hasAllPrefetched = prefetched.length === uniqueIds.length;
  const channelsQuery = hasAllPrefetched
    ? undefined
    : db
        .select(CHANNEL_COLUMNS)
        .from(communityChannel)
        .where(
          and(
            inArray(communityChannel.id, jsonTextSet(db, uniqueIds)),
            eq(communityChannel.type, "group_dm"),
          ),
        );
  const input = { channelIds: uniqueIds, channelsQuery };
  return opts?.plan
    ? hydrateGroupDmSummaries(db, hasAllPrefetched ? prefetched : [], input, opts.plan)
    : hydrateGroupDmSummaries(db, hasAllPrefetched ? prefetched : [], input);
}

export function buildSoftDeleteBotGroupDmMemberStatement(
  db: Database,
  botId: string,
  ownerScopedIds: SQLWrapper,
) {
  const botGroupDmChannelIds = db
    .select({ channelId: communityChannelMember.channelId })
    .from(communityChannelMember)
    .innerJoin(
      communityChannel,
      eq(communityChannel.id, communityChannelMember.channelId),
    )
    .where(
      and(
        eq(communityChannelMember.userId, botId),
        eq(communityChannel.type, "group_dm"),
      ),
    );
  return db
    .delete(communityChannelMember)
    .where(
      and(
        inArray(communityChannelMember.userId, ownerScopedIds),
        inArray(communityChannelMember.channelId, botGroupDmChannelIds),
      ),
    );
}

export async function listGroupDMs(db: Database, userId: string) {
  const channels = await db
    .select(CHANNEL_COLUMNS)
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
  return hydrateGroupDmSummaries(db, channels);
}

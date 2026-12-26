import { aliasedTable, and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityServer,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { createBatchPlan, dedupNonEmptyIds } from "../../batch";
import { chunk, D1_MAX_IN_PARAMS } from "../chunk";
import { jsonTextSet } from "../json-set";
import { canSeePrivateChannel } from "../../../lib/community-roles";
import {
  CHANNEL_PERMISSION_OVERRIDE_RELATIONS,
  isChannelPermissionOverrideRelation,
  resolveChannelPermission,
  type ChannelPermissionOverrideRelation,
} from "../../../lib/community-capabilities";
import { compareAsciiSqliteBinary } from "../../../lib/sqlite-binary";
import { sortServerRailRows } from "../../../community/server-rail";
import { mergeChannelPermissionOverride } from "./batch-reads";
import { CHANNEL_COLUMNS, channelColumns, type CommunityChannelRow } from "./channel";
import {
  buildServerRailSnapshotStatements,
  projectServerRailSnapshot,
} from "./server-rail";
import { effectiveBotFlagSql } from "./channel-readable-sql";
import { buildUserServerSummariesQuery } from "./server";

const refAccessMember = aliasedTable(communityChannelMember, "ref_access_member");
const refPermMember = aliasedTable(communityChannelMember, "ref_perm_member");
const refBotOwnerMember = alias(communityServerMember, "ref_bot_owner_member");
const refBotOwnerAccess = alias(communityChannelMember, "ref_bot_owner_access");
const viewerGroupAccess = aliasedTable(communityChannelMember, "viewer_group_access");
const refThreadChild = aliasedTable(communityChannel, "ref_thread_child");
const refThreadParent = aliasedTable(communityChannel, "ref_thread_parent");
const REF_THREAD_CHILD_COLUMNS = channelColumns(refThreadChild);

export type RefServerSummaryRow = Awaited<
  ReturnType<typeof buildUserServerSummariesQuery>
>[number];

export type RefTopLevelChannelEntry = {
  channel: CommunityChannelRow;
  isPrivate: boolean;
  isCreator: boolean;
  isChannelMember: boolean;
};

export type RefGroupSummaryRow = {
  id: string;
  channel: CommunityChannelRow;
  memberPreviews: Array<{ name: string }>;
};

export type RefThreadChannelBySeqRow = CommunityChannelRow & {
  rootSeq: number;
};

type RawGroupMemberPreviewRow = {
  memberRowId: string;
  channelId: string;
  addedAt: string;
  name: string;
};

/**
 * Single D1 batch RPC for channel-ref container & top-level channel resolution
 * (Ref Wave 1+2): resolves rail-ordered viewer servers (without mention-count
 * subqueries), top-level server channels via `LEFT JOIN user` + aliased
 * `community_channel_member` joins evaluated in JS with strict `perm_none`
 * precedence (zero correlated EXISTS, zero bare-column collisions), and
 * targeted `group_dm` channels + unnamed group member previews.
 */
export async function batchResolveRefContainersAndTopLevelChannels(
  db: Database,
  input: {
    viewerId: string;
    serverLookups: ReadonlyArray<{
      serverName: string;
      discriminator: string;
      channelNames: readonly string[];
    }>;
    groupIds: readonly string[];
    serverThreadLookups?: ReadonlyArray<{
      serverName: string;
      discriminator: string;
      channelName: string;
      seqs: readonly number[];
    }>;
    groupThreadLookups?: ReadonlyArray<{
      groupId: string;
      seqs: readonly number[];
    }>;
  },
): Promise<{
  servers: RefServerSummaryRow[];
  topLevelChannels: RefTopLevelChannelEntry[];
  groups: RefGroupSummaryRow[];
  threadChannels: RefThreadChannelBySeqRow[];
}> {
  const uniqueGroupIds = dedupNonEmptyIds(input.groupIds);
  const hasServerLookups = input.serverLookups.length > 0;
  if (!hasServerLookups && uniqueGroupIds.length === 0) {
    return { servers: [], topLevelChannels: [], groups: [], threadChannels: [] };
  }

  const plan = createBatchPlan();
  const serversSlot = plan.addIf(
    hasServerLookups,
    () => buildUserServerSummariesQuery(db, input.viewerId),
    [],
  );
  const railSlot = plan.addTupleIf(
    hasServerLookups,
    () => buildServerRailSnapshotStatements(db, input.viewerId),
  );

  const channelQueries = [];
  for (const lookup of input.serverLookups) {
    const uniqueNames = dedupNonEmptyIds(lookup.channelNames);
    for (const nameBatch of chunk(uniqueNames, D1_MAX_IN_PARAMS - 12)) {
      channelQueries.push(
        db
          .select({
            ...CHANNEL_COLUMNS,
            categoryPrivate: sql<number | null>`${communityCategory.private}`.as(
              "category_private",
            ),
            memberRole: sql<string>`${communityServerMember.role}`.as("member_role"),
            viewerUserId: sql<string | null>`${user.id}`.as("viewer_user_id"),
            viewerIsBot: sql<number | null>`${user.isBot}`.as("viewer_is_bot"),
            viewerOwnerUserId: sql<string | null>`${user.ownerUserId}`.as("viewer_owner_user_id"),
            botOwnerHideMyBots: effectiveBotFlagSql(
              refBotOwnerMember.id,
              communityServerMember.hideMyBots,
            ).as("ref_bot_hide_my_bots"),
            botOwnerAllowInPrivate: effectiveBotFlagSql(
              refBotOwnerMember.id,
              communityServerMember.allowBotInPrivateWithoutOwner,
            ).as("ref_bot_allow_private"),
            botOwnerAccessId: sql<string | null>`${refBotOwnerAccess.id}`.as("ref_bot_owner_access_id"),
            accessMemberId: sql<string | null>`${refAccessMember.id}`.as("access_member_id"),
            permRelation: sql<string | null>`${refPermMember.relation}`.as("perm_relation"),
          })
          .from(communityServer)
          .innerJoin(
            communityServerMember,
            and(
              eq(communityServerMember.serverId, communityServer.id),
              eq(communityServerMember.userId, input.viewerId),
            ),
          )
          .leftJoin(user, eq(user.id, communityServerMember.userId))
          .leftJoin(
            refBotOwnerMember,
            and(
              eq(refBotOwnerMember.serverId, communityServer.id),
              eq(refBotOwnerMember.userId, user.ownerUserId),
            ),
          )
          .innerJoin(
            communityChannel,
            and(
              eq(communityChannel.serverId, communityServer.id),
              isNull(communityChannel.parentChannelId),
              inArray(communityChannel.name, nameBatch),
            ),
          )
          .leftJoin(communityCategory, eq(communityCategory.id, communityChannel.categoryId))
          .leftJoin(
            refBotOwnerAccess,
            and(
              eq(refBotOwnerAccess.channelId, communityChannel.id),
              eq(refBotOwnerAccess.userId, user.ownerUserId),
              eq(refBotOwnerAccess.relation, "access"),
            ),
          )
          .leftJoin(
            refAccessMember,
            and(
              eq(refAccessMember.channelId, communityChannel.id),
              eq(refAccessMember.userId, input.viewerId),
              eq(refAccessMember.relation, "access"),
            ),
          )
          .leftJoin(
            refPermMember,
            and(
              eq(refPermMember.channelId, communityChannel.id),
              eq(refPermMember.userId, input.viewerId),
              inArray(refPermMember.relation, CHANNEL_PERMISSION_OVERRIDE_RELATIONS),
            ),
          )
          .where(
            and(
              sql`${communityServer.name} COLLATE NOCASE = ${lookup.serverName}`,
              eq(communityServer.discriminator, lookup.discriminator),
            ),
          ),
      );
    }
  }
  const channelsSlot = plan.addChunks(channelQueries);

  const groupChannelsSlot = plan.addIf(
    uniqueGroupIds.length > 0,
    () =>
      db
        .select(CHANNEL_COLUMNS)
        .from(communityChannelMember)
        .crossJoin(communityChannel)
        .where(
          and(
            eq(communityChannelMember.userId, input.viewerId),
            eq(communityChannelMember.relation, "access"),
            eq(communityChannel.id, communityChannelMember.channelId),
            inArray(communityChannel.id, jsonTextSet(db, uniqueGroupIds)),
            eq(communityChannel.type, "group_dm"),
          ),
        ),
    [],
  );
  const groupMembersSlot = plan.addIf(
    uniqueGroupIds.length > 0,
    () =>
      db
        .select({
          memberRowId: sql<string>`${communityChannelMember.id}`.as("member_row_id"),
          channelId: communityChannelMember.channelId,
          addedAt: communityChannelMember.addedAt,
          name: user.name,
        })
        .from(viewerGroupAccess)
        .innerJoin(
          communityChannel,
          and(
            eq(communityChannel.id, viewerGroupAccess.channelId),
            eq(communityChannel.type, "group_dm"),
            or(isNull(communityChannel.name), eq(communityChannel.name, "")),
          ),
        )
        .innerJoin(
          communityChannelMember,
          and(
            eq(communityChannelMember.channelId, viewerGroupAccess.channelId),
            eq(communityChannelMember.relation, "access"),
          ),
        )
        .innerJoin(
          user,
          and(
            eq(user.id, communityChannelMember.userId),
            isNull(user.deletedAt),
          ),
        )
        .where(
          and(
            eq(viewerGroupAccess.userId, input.viewerId),
            eq(viewerGroupAccess.relation, "access"),
            inArray(viewerGroupAccess.channelId, jsonTextSet(db, uniqueGroupIds)),
          ),
        ),
    [],
  );

  const inlineThreadSelect = {
    ...REF_THREAD_CHILD_COLUMNS,
    rootSeq: sql<number>`${communityMessage.seq}`.as("root_seq"),
  };
  const inlineThreadQueries = [];
  const positiveSeqChunks = (seqs: readonly number[]) =>
    chunk([...new Set(seqs.filter((seq) => Number.isInteger(seq) && seq > 0))], D1_MAX_IN_PARAMS - 6);
  for (const lookup of input.serverThreadLookups ?? []) {
    for (const seqBatch of positiveSeqChunks(lookup.seqs)) {
      inlineThreadQueries.push(
        db
          .select(inlineThreadSelect)
          .from(communityServer)
          .innerJoin(communityServerMember, and(eq(communityServerMember.serverId, communityServer.id), eq(communityServerMember.userId, input.viewerId)))
          .innerJoin(refThreadParent, and(eq(refThreadParent.serverId, communityServer.id), isNull(refThreadParent.parentChannelId), eq(refThreadParent.name, lookup.channelName)))
          .innerJoin(communityMessage, and(eq(communityMessage.channelId, refThreadParent.id), inArray(communityMessage.seq, seqBatch)))
          .innerJoin(refThreadChild, and(eq(refThreadChild.parentChannelId, refThreadParent.id), eq(refThreadChild.parentMessageId, communityMessage.id)))
          .where(and(sql`${communityServer.name} COLLATE NOCASE = ${lookup.serverName}`, eq(communityServer.discriminator, lookup.discriminator))),
      );
    }
  }
  for (const lookup of input.groupThreadLookups ?? []) {
    for (const seqBatch of positiveSeqChunks(lookup.seqs)) {
      inlineThreadQueries.push(
        db
          .select(inlineThreadSelect)
          .from(viewerGroupAccess)
          .innerJoin(refThreadParent, and(eq(refThreadParent.id, viewerGroupAccess.channelId), eq(refThreadParent.type, "group_dm")))
          .innerJoin(communityMessage, and(eq(communityMessage.channelId, refThreadParent.id), inArray(communityMessage.seq, seqBatch)))
          .innerJoin(refThreadChild, and(eq(refThreadChild.parentChannelId, refThreadParent.id), eq(refThreadChild.parentMessageId, communityMessage.id)))
          .where(and(eq(viewerGroupAccess.userId, input.viewerId), eq(viewerGroupAccess.relation, "access"), eq(viewerGroupAccess.channelId, lookup.groupId))),
      );
    }
  }
  const inlineThreadsSlot = plan.addChunks(inlineThreadQueries);

  const res = await plan.execute(db);
  const railSnapshot = res.get(railSlot);
  const servers = railSnapshot
    ? sortServerRailRows(projectServerRailSnapshot(railSnapshot), res.get(serversSlot))
    : [];

  const topLevelChannels: RefTopLevelChannelEntry[] = [];
  const rawChannelRows = res.get(channelsSlot);
  if (rawChannelRows.length > 0) {
    const foldedByChannelId = new Map<
      string,
      {
        channel: CommunityChannelRow;
        categoryPrivate: number | null;
        memberRole: string;
        viewerUserId: string | null;
        viewerIsBot: number | null;
        viewerOwnerUserId: string | null;
        botOwnerHideMyBots: boolean | null;
        botOwnerAllowInPrivate: boolean | null;
        hasBotOwnerAccess: boolean;
        hasAccessMember: boolean;
        override: ChannelPermissionOverrideRelation | null;
      }
    >();
    for (const row of rawChannelRows) {
      const {
        categoryPrivate,
        memberRole,
        viewerUserId,
        viewerIsBot,
        viewerOwnerUserId,
        botOwnerHideMyBots,
        botOwnerAllowInPrivate,
        botOwnerAccessId,
        accessMemberId,
        permRelation,
        ...channel
      } = row;
      const existing = foldedByChannelId.get(channel.id);
      const validOverride =
        permRelation && isChannelPermissionOverrideRelation(permRelation) ? permRelation : null;
      if (!existing) {
        foldedByChannelId.set(channel.id, {
          channel,
          categoryPrivate,
          memberRole,
          viewerUserId,
          viewerIsBot,
          viewerOwnerUserId,
          botOwnerHideMyBots,
          botOwnerAllowInPrivate,
          hasBotOwnerAccess: botOwnerAccessId !== null,
          hasAccessMember: accessMemberId !== null,
          override: validOverride,
        });
      } else {
        if (accessMemberId !== null) existing.hasAccessMember = true;
        if (botOwnerAccessId !== null) existing.hasBotOwnerAccess = true;
        existing.override = mergeChannelPermissionOverride(existing.override, validOverride);
      }
    }
    for (const entry of foldedByChannelId.values()) {
      if (entry.viewerUserId === null) continue;
      const isPrivate = (entry.categoryPrivate ?? 0) === 1;
      const isUnattendedPrivateBot = Boolean(entry.viewerIsBot) && isPrivate
        && Boolean(entry.viewerOwnerUserId) && entry.botOwnerAllowInPrivate !== true
        && entry.channel.creatorId !== entry.viewerOwnerUserId && !entry.hasBotOwnerAccess;
      const isBot = Boolean(entry.viewerIsBot);
      const applyBotDefault = isBot && entry.botOwnerHideMyBots !== true;
      const permission = resolveChannelPermission(
        {
          postingPolicy: entry.channel.postingPolicy,
          botDefaultPermission: entry.channel.botDefaultPermission,
        },
        {
          userId: input.viewerId,
          role: entry.memberRole,
          isBot,
          applyBotDefault,
        },
        entry.override,
      );
      if (permission === "none") continue;
      topLevelChannels.push({
        channel: entry.channel,
        isPrivate,
        isCreator: entry.channel.creatorId === input.viewerId,
        isChannelMember: entry.hasAccessMember && !isUnattendedPrivateBot,
      });
    }
  }

  const groups: RefGroupSummaryRow[] = [];
  const groupChannels = res.get(groupChannelsSlot);
  if (groupChannels.length > 0) {
    const membersByGroup = new Map<string, RawGroupMemberPreviewRow[]>();
    for (const row of res.get(groupMembersSlot)) {
      const bucket = membersByGroup.get(row.channelId) ?? [];
      bucket.push(row);
      membersByGroup.set(row.channelId, bucket);
    }
    for (const bucket of membersByGroup.values()) {
      bucket.sort(
        (a, b) =>
          a.addedAt.localeCompare(b.addedAt)
          || compareAsciiSqliteBinary(a.memberRowId, b.memberRowId),
      );
    }
    for (const channel of groupChannels) {
      const members = membersByGroup.get(channel.id) ?? [];
      groups.push({
        id: channel.id,
        channel,
        memberPreviews: members.slice(0, 4).map((member) => ({ name: member.name })),
      });
    }
  }

  const readableThreadParentIds = new Set<string>([
    ...topLevelChannels
      .filter((entry) => !entry.isPrivate || canSeePrivateChannel(entry))
      .map((entry) => entry.channel.id),
    ...groups.map((group) => group.id),
  ]);
  const threadChannels = res
    .get(inlineThreadsSlot)
    .filter((row) => Boolean(row.parentChannelId && readableThreadParentIds.has(row.parentChannelId)));
  return { servers, topLevelChannels, groups, threadChannels };
}

/**
 * Single D1 batch RPC for channel-ref thread resolution (Ref Wave 3+4):
 * joins `community_message` with `community_channel` by `(parent_channel_id,
 * parent_message_id)` per parent channel, chunking `seqs` at `<= D1_MAX_IN_PARAMS`
 * (`<= 90` seqs + `channelId` <= 91 binds). Intentionally omits `deleted_at IS NULL`
 * and `community_channel.type` filters to preserve soft-deleted root parity.
 */
export async function batchResolveThreadChannelsByRootSeqs(
  db: Database,
  parentSeqPairs: ReadonlyArray<{
    parentChannelId: string;
    seqs: readonly number[];
  }>,
): Promise<RefThreadChannelBySeqRow[]> {
  const plan = createBatchPlan();
  const threadQueries = [];
  for (const pair of parentSeqPairs) {
    const uniqueSeqs = [
      ...new Set(pair.seqs.filter((seq) => Number.isInteger(seq) && seq > 0)),
    ];
    for (const seqBatch of chunk(uniqueSeqs, D1_MAX_IN_PARAMS)) {
      threadQueries.push(
        db
          .select({
            ...CHANNEL_COLUMNS,
            rootSeq: sql<number>`${communityMessage.seq}`.as("root_seq"),
          })
          .from(communityMessage)
          .innerJoin(
            communityChannel,
            and(
              eq(communityChannel.parentChannelId, communityMessage.channelId),
              eq(communityChannel.parentMessageId, communityMessage.id),
            ),
          )
          .where(
            and(
              eq(communityMessage.channelId, pair.parentChannelId),
              inArray(communityMessage.seq, seqBatch),
            ),
          ),
      );
    }
  }
  const slot = plan.addChunks(threadQueries);
  const res = await plan.execute(db);
  return res.get(slot);
}

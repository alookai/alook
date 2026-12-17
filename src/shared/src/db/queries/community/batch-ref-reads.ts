import { aliasedTable, and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { BatchItem } from "drizzle-orm/batch";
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
import { runBatchDynamic } from "../../batch";
import { chunk, D1_MAX_IN_PARAMS } from "../chunk";
import { jsonTextSet } from "../json-set";
import {
  CHANNEL_PERMISSION_OVERRIDE_RELATIONS,
  isChannelPermissionOverrideRelation,
  resolveChannelPermission,
  type ChannelPermissionOverrideRelation,
} from "../../../lib/community-capabilities";
import { compareAsciiSqliteBinary } from "../../../lib/sqlite-binary";
import { sortServerRailRows } from "../../../community/server-rail";
import { CHANNEL_COLUMNS, type CommunityChannelRow } from "./channel";
import {
  buildServerRailSnapshotStatements,
  projectServerRailSnapshot,
} from "./server-rail";

const refAccessMember = aliasedTable(communityChannelMember, "ref_access_member");
const refPermMember = aliasedTable(communityChannelMember, "ref_perm_member");
const refBotOwnerMember = alias(communityServerMember, "ref_bot_owner_member");
const refBotOwnerAccess = alias(communityChannelMember, "ref_bot_owner_access");
const viewerGroupAccess = aliasedTable(communityChannelMember, "viewer_group_access");

export type RefServerSummaryRow = {
  id: string;
  name: string;
  discriminator: string;
  description: string | null;
  icon: string | null;
  official: boolean;
  ownerId: string;
  invitePolicy: string;
  privateChannelCreatePolicy: string;
  defaultNotificationLevel: string;
  theme: string | null;
  createdAt: string;
  role: string;
  memberId: string;
};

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

type RawRefTopLevelChannelRow = CommunityChannelRow & {
  categoryPrivate: number | null;
  memberRole: string;
  viewerUserId: string | null;
  viewerIsBot: number | null;
  viewerOwnerUserId: string | null;
  botOwnerHideMyBots: boolean | null;
  botOwnerAllowInPrivate: boolean | null;
  botOwnerAccessId: string | null;
  accessMemberId: string | null;
  permRelation: string | null;
};

type RawGroupMemberPreviewRow = {
  memberRowId: string;
  channelId: string;
  addedAt: string;
  name: string;
};

function mergeOverridePrecedence(
  prev: ChannelPermissionOverrideRelation | null,
  next: ChannelPermissionOverrideRelation,
): ChannelPermissionOverrideRelation {
  // Strict precedence matching `channelNotPermissionNoneSql`: `perm_none` > `perm_read` > `poster`.
  if (next === "perm_none" || prev === "perm_none") return "perm_none";
  if (next === "perm_read" || prev === "perm_read") return "perm_read";
  return "poster";
}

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
  },
): Promise<{
  servers: RefServerSummaryRow[];
  topLevelChannels: RefTopLevelChannelEntry[];
  groups: RefGroupSummaryRow[];
}> {
  const uniqueGroupIds = [...new Set(input.groupIds.filter((id) => id.length > 0))];
  const hasServerLookups = input.serverLookups.length > 0;
  if (!hasServerLookups && uniqueGroupIds.length === 0) {
    return { servers: [], topLevelChannels: [], groups: [] };
  }

  const statements: BatchItem<"sqlite">[] = [];
  let serversIdx = -1;
  let railStartIdx = -1;
  let channelStartIdx = -1;
  let channelChunkCount = 0;
  let groupChannelsIdx = -1;
  let groupMembersIdx = -1;

  if (hasServerLookups) {
    serversIdx = statements.length;
    statements.push(
      db
        .select({
          id: communityServer.id,
          name: communityServer.name,
          discriminator: communityServer.discriminator,
          description: communityServer.description,
          icon: communityServer.icon,
          official: communityServer.official,
          ownerId: communityServer.ownerId,
          invitePolicy: communityServer.invitePolicy,
          privateChannelCreatePolicy: communityServer.privateChannelCreatePolicy,
          defaultNotificationLevel: communityServer.defaultNotificationLevel,
          theme: communityServer.theme,
          createdAt: communityServer.createdAt,
          role: communityServerMember.role,
          memberId: sql<string>`${communityServerMember.id}`.as("member_id"),
        })
        .from(communityServer)
        .innerJoin(
          communityServerMember,
          and(
            eq(communityServerMember.serverId, communityServer.id),
            eq(communityServerMember.userId, input.viewerId),
          ),
        )
        .orderBy(asc(communityServerMember.joinedAt), asc(communityServer.id)),
    );

    const [memberships, folders, items, rail] = buildServerRailSnapshotStatements(
      db,
      input.viewerId,
    );
    railStartIdx = statements.length;
    statements.push(memberships, folders, items, rail);

    channelStartIdx = statements.length;
    for (const lookup of input.serverLookups) {
      const uniqueNames = [...new Set(lookup.channelNames.filter((name) => name.length > 0))];
      for (const nameBatch of chunk(uniqueNames, D1_MAX_IN_PARAMS - 12)) {
        statements.push(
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
              botOwnerHideMyBots: refBotOwnerMember.hideMyBots,
              botOwnerAllowInPrivate: refBotOwnerMember.allowBotInPrivateWithoutOwner,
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
        channelChunkCount += 1;
      }
    }
  }

  if (uniqueGroupIds.length > 0) {
    groupChannelsIdx = statements.length;
    statements.push(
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
    );

    groupMembersIdx = statements.length;
    statements.push(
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
    );
  }

  const results = await runBatchDynamic(db, statements);

  let servers: RefServerSummaryRow[] = [];
  if (serversIdx >= 0 && railStartIdx >= 0) {
    const rawServers = results[serversIdx] as RefServerSummaryRow[];
    const railSnapshot = projectServerRailSnapshot([
      results[railStartIdx] as Parameters<typeof projectServerRailSnapshot>[0][0],
      results[railStartIdx + 1] as Parameters<typeof projectServerRailSnapshot>[0][1],
      results[railStartIdx + 2] as Parameters<typeof projectServerRailSnapshot>[0][2],
      results[railStartIdx + 3] as Parameters<typeof projectServerRailSnapshot>[0][3],
    ]);
    servers = sortServerRailRows(railSnapshot, rawServers);
  }

  const topLevelChannels: RefTopLevelChannelEntry[] = [];
  if (channelStartIdx >= 0 && channelChunkCount > 0) {
    const rawChannelRows = (
      results.slice(
        channelStartIdx,
        channelStartIdx + channelChunkCount,
      ) as RawRefTopLevelChannelRow[][]
    ).flat();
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
        if (validOverride) {
          existing.override = mergeOverridePrecedence(existing.override, validOverride);
        }
      }
    }
    for (const entry of foldedByChannelId.values()) {
      if (entry.viewerUserId === null) continue;
      const isPrivate = (entry.categoryPrivate ?? 0) === 1;
      const isUnattendedPrivateBot = Boolean(entry.viewerIsBot) && isPrivate
        && Boolean(entry.viewerOwnerUserId) && entry.botOwnerAllowInPrivate !== true
        && entry.channel.creatorId !== entry.viewerOwnerUserId && !entry.hasBotOwnerAccess;
      const effectiveIsBot = Boolean(entry.viewerIsBot) && entry.botOwnerHideMyBots === false;
      const permission = resolveChannelPermission(
        {
          postingPolicy: entry.channel.postingPolicy,
          botDefaultPermission: entry.channel.botDefaultPermission,
        },
        {
          userId: input.viewerId,
          role: entry.memberRole,
          isBot: effectiveIsBot,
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
  if (groupChannelsIdx >= 0 && groupMembersIdx >= 0) {
    const groupChannels = results[groupChannelsIdx] as CommunityChannelRow[];
    const memberRows = results[groupMembersIdx] as RawGroupMemberPreviewRow[];
    const membersByGroup = new Map<string, RawGroupMemberPreviewRow[]>();
    for (const row of memberRows) {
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

  return { servers, topLevelChannels, groups };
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
  const statements: BatchItem<"sqlite">[] = [];
  for (const pair of parentSeqPairs) {
    const uniqueSeqs = [
      ...new Set(pair.seqs.filter((seq) => Number.isInteger(seq) && seq > 0)),
    ];
    for (const seqBatch of chunk(uniqueSeqs, D1_MAX_IN_PARAMS)) {
      statements.push(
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
  if (statements.length === 0) return [];
  const results = await runBatchDynamic(db, statements);
  return (results as RefThreadChannelBySeqRow[][]).flat();
}

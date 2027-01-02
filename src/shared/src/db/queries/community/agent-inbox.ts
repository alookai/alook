import { getAlookPageEmbeds } from "../../../community/page";
import { and, desc, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import {
  accountChannelCursor,
  communityChannel,
  communityChannelMember,
  communityMention,
  UNREAD_MENTION_SQL,
  communityMessage,
  communityServer,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { createBatchPlan, runBatch, runBatchDynamic } from "../../batch";
import {
  addAccountDiscoverySlots,
  discoverAccountAnchorScope,
} from "../../../community/kernel/discovery";
import { buildMessageAttachmentsQuery, sortBatchedAttachments } from "./batch-reads";
import { buildUserMarkAnchorsQuery } from "./mark";
import { buildBumpReadCursorsBatchStatements } from "./read-state";
import {
  formatSeq,
  type AgentAttachmentRef,
  type Message,
  type MessageContent,
  type ReplyRef,
  type Seq,
} from "../../../community/cli-contract";
import {
  extractBotMemoryUpdateFromEmbeds,
  toBotMemoryUpdateAgentPayload,
} from "../../../community/bot-memory-update";
import {
  DECISION_CARD_MESSAGE_TYPE,
  extractDecisionCardFromEmbeds,
  parseRawEmbedsArray,
  toDecisionCardAgentPayload,
} from "../../../community/decision-card";
import {
  extractForwardedMessageFromEmbeds,
  formatForwardedMessageAgentText,
  mergeForwardedPageEmbeds,
} from "../../../community/forward";
import { findRawOwnerMessageAuthEmbed } from "../../../contracts/owner-auth-contract";
import { formatHandle } from "../../../lib/discriminator";
import type { VisibleTopLevelChannel } from "./channel";
import type { ReadableHomeAnchorChannel } from "./dm";
import { batchUnreadCandidatesAndThreads } from "./inbox";
import {
  agentMentionUnreadConditions,
  pickResyncWakeMessageIds,
  resyncDirectAllSql,
  resyncMentionJoinCondition,
} from "./inbox-unread-helpers";
import { listParticipatingThreadIds } from "./thread";
import { reachIsParticipantSet } from "../../../lib/community-roles";
import { chunk, D1_MAX_IN_PARAMS } from "../chunk";
import { jsonTextSet } from "../json-set";
import { withD1Retry } from "../../resilience";
import {
  hasDirectMentionSql,
  loadUserNotificationSettingLookup,
  resolveEffectiveNotificationLevel,
  type NotificationSettingLookup,
} from "./notification-eligibility";
import {
  buildScopeInfo,
  classifySenderRelation,
  formatAgentSender,
  resolveAgentReplyRefs,
  resolveSenderFriendRelations,
  resolveUnreadNoticeChannel,
  resolveUnreadNoticeChannelsBatch,
  unreadNoticeChannelKey,
  type PrefetchedAgentUser,
  type PrefetchedScopeChannel,
  type PrefetchedScopeInfo,
  type ToAgentMessageOptions,
  type UnreadNoticeChannelHint,
} from "./agent-notice-ref";

export {
  resolveUnreadNoticeChannel,
  resolveUnreadNoticeChannelsBatch,
  unreadNoticeChannelKey,
  type PrefetchedAgentUser,
  type PrefetchedScopeChannel,
  type PrefetchedScopeInfo,
  type ToAgentMessageOptions,
  type UnreadNoticeChannelHint,
};

import { listMessagesBySeq, SEQ_MESSAGE_COLUMNS, type RawSeqMessage } from "./message";
import { isNotSystemMessageSql } from "./system-message-sql";
export { listMessagesBySeq };
export type RawAgentMessage = RawSeqMessage;

const nonSystemAgentMessage = isNotSystemMessageSql(communityMessage.type);
const channelJoinBaselineGuard = sql`
  ${communityMessage.createdAt} > COALESCE(
    ${communityChannelMember.addedAt},
    ${communityServerMember.joinedAt},
    ''
  )
`;
const channelJoinBaselinePostFilter = sql`
  +${communityMessage.createdAt} > COALESCE(
    ${communityChannelMember.addedAt},
    ${communityServerMember.joinedAt},
    ''
  )
`;

function chunkedQuery<T>(
  ids: string[],
  run: (batch: string[]) => Promise<T[]>,
  retryRoute?: string,
): Promise<T[]> {
  if (ids.length === 0) return Promise.resolve([]);
  return Promise.all(
    chunk(ids, D1_MAX_IN_PARAMS).map((batch) =>
      retryRoute ? withD1Retry(() => run(batch), { route: retryRoute }) : run(batch),
    ),
  ).then((rows) => rows.flat());
}

async function resolveScopeRefs(
  db: Database,
  scopes: Array<{ channelId: string }>,
  viewerId: string,
  prefetchedChannels?: ReadonlyMap<string, PrefetchedScopeChannel>,
): Promise<Map<string, PrefetchedScopeInfo>> {
  const channelIds = [...new Set(scopes.map((s) => s.channelId))];
  if (channelIds.length === 0) return new Map();

  const prefetchedList: PrefetchedScopeChannel[] = [];
  const missingIds: string[] = [];
  for (const id of channelIds) {
    const cached = prefetchedChannels?.get(id);
    if (cached) prefetchedList.push(cached);
    else missingIds.push(id);
  }
  const fetchedChannels = await chunkedQuery(
    missingIds,
    (ids) =>
      db
        .select({
          id: communityChannel.id,
          name: communityChannel.name,
          type: communityChannel.type,
          serverId: communityChannel.serverId,
          parentChannelId: communityChannel.parentChannelId,
          parentMessageId: communityChannel.parentMessageId,
        })
        .from(communityChannel)
        .where(inArray(communityChannel.id, ids)),
    "community/agent-inbox:scope-channels",
  );
  const channels = [...prefetchedList, ...fetchedChannels];
  const knownById = new Map<string, { id: string; name: string | null; type: string | null }>();
  for (const ch of [...(prefetchedChannels?.values() ?? []), ...channels]) {
    knownById.set(ch.id, { id: ch.id, name: ch.name, type: ch.type });
  }

  const uniq = (vals: Array<string | null | undefined>) => [
    ...new Set(vals.filter((x): x is string => Boolean(x))),
  ];
  const [dmPeers, fetchedParents, servers, parentMsgs] = await Promise.all([
    chunkedQuery(
      uniq(channels.flatMap((c) => c.type === "dm" ? [c.id] : c.parentChannelId && !c.serverId ? [c.parentChannelId] : [])),
      (ids) =>
        db
          .select({
            channelId: communityChannelMember.channelId,
            name: user.name,
            discriminator: user.discriminator,
          })
          .from(communityChannelMember)
          .innerJoin(user, eq(user.id, communityChannelMember.userId))
          .where(
            and(
              inArray(communityChannelMember.channelId, ids),
              eq(communityChannelMember.relation, "access"),
              ne(communityChannelMember.userId, viewerId),
            ),
          ),
      "community/agent-inbox:dm-peers",
    ),
    chunkedQuery(
      uniq(channels.map((c) => c.parentChannelId)).filter((id) => !knownById.has(id)),
      (ids) =>
        db
          .select({ id: communityChannel.id, name: communityChannel.name, type: communityChannel.type })
          .from(communityChannel)
          .where(inArray(communityChannel.id, ids)),
      "community/agent-inbox:scope-context",
    ),
    chunkedQuery(
      uniq(channels.map((c) => c.serverId)),
      (ids) =>
        db
          .select({ id: communityServer.id, name: communityServer.name, discriminator: communityServer.discriminator })
          .from(communityServer)
          .where(inArray(communityServer.id, ids)),
      "community/agent-inbox:scope-context",
    ),
    chunkedQuery(
      uniq(channels.map((c) => c.parentMessageId)),
      (ids) =>
        db
          .select({ id: communityMessage.id, seq: communityMessage.seq })
          .from(communityMessage)
          .where(inArray(communityMessage.id, ids)),
      "community/agent-inbox:scope-context",
    ),
  ]);

  const peerByDm = new Map<string, string>();
  for (const row of dmPeers) {
    if (!peerByDm.has(row.channelId)) peerByDm.set(row.channelId, formatHandle(row.name, row.discriminator));
  }
  const parentById = new Map(knownById);
  for (const c of fetchedParents) parentById.set(c.id, c);
  const serverHandleById = new Map(servers.map((s) => [s.id, formatHandle(s.name, s.discriminator)]));
  const parentSeqById = new Map(parentMsgs.map((m) => [m.id, m.seq]));

  const out = new Map<string, PrefetchedScopeInfo>();
  for (const ch of channels) {
    const parent = ch.parentChannelId ? parentById.get(ch.parentChannelId) : undefined;
    const peerSegment = ch.type === "dm" ? peerByDm.get(ch.id) : parent?.type === "dm" ? peerByDm.get(parent.id) : undefined;
    if (ch.type === "dm" && !peerSegment) throw new Error("DM peer identity unavailable");
    const info = buildScopeInfo(ch, {
      peerSegment,
      parent,
      rootSeq: ch.parentMessageId ? parentSeqById.get(ch.parentMessageId) : undefined,
      serverHandle: ch.serverId ? serverHandleById.get(ch.serverId) : undefined,
    });
    if (!info) throw new Error("Channel identity unavailable");
    out.set(ch.id, info);
  }
  return out;
}

export async function toAgentMessages(
  db: Database,
  rows: RawAgentMessage[],
  viewerId: string,
  attachmentsByMessageId?:
    | Map<string, AgentAttachmentRef[]>
    | Promise<Map<string, AgentAttachmentRef[]>>,
  opts?: ToAgentMessageOptions,
): Promise<Message[]> {
  if (rows.length === 0) return [];
  const missingScopes = opts?.prefetchedScopeRefs
    ? rows.filter((r) => !opts.prefetchedScopeRefs!.has(r.channelId))
    : rows;
  const authorIds = [...new Set(rows.map((r) => r.authorId))];
  const botOwnerId = opts?.botOwnerId;
  const missingAuthorIds = opts?.prefetchedUsers
    ? authorIds.filter((id) => {
        const u = opts.prefetchedUsers!.get(id);
        return !u || (Boolean(botOwnerId) && u.ownerUserId === undefined && id !== botOwnerId);
      })
    : authorIds;
  const friendCandidateIds = botOwnerId
    ? authorIds.filter((id) => {
        const u = opts?.prefetchedUsers?.get(id);
        return id !== botOwnerId && id !== viewerId && !(u?.isBot && u.ownerUserId === botOwnerId);
      })
    : [];
  const missingReplyRows = opts?.prefetchedReplyRefs
    ? rows.filter((r) => r.replyToId && !opts.prefetchedReplyRefs!.has(`${r.channelId}\u0000${r.replyToId}`))
    : rows;
  const [fetchedRefs, fetchedUsers, fetchedReplies, resolvedAtts, friendRelations] = await Promise.all([
    missingScopes.length > 0
      ? resolveScopeRefs(db, missingScopes, viewerId, opts?.prefetchedChannels)
      : Promise.resolve(new Map<string, PrefetchedScopeInfo>()),
    chunkedQuery(missingAuthorIds, (ids) =>
      db
        .select({
          id: user.id, name: user.name, discriminator: user.discriminator,
          isBot: user.isBot, ownerUserId: user.ownerUserId,
        })
        .from(user)
        .where(inArray(user.id, ids)),
    ),
    missingReplyRows.some((r) => r.replyToId)
      ? resolveAgentReplyRefs(db, missingReplyRows)
      : Promise.resolve(new Map<string, ReplyRef>()),
    attachmentsByMessageId ? Promise.resolve(attachmentsByMessageId) : Promise.resolve(undefined),
    botOwnerId && friendCandidateIds.length > 0
      ? resolveSenderFriendRelations(db, botOwnerId, viewerId, friendCandidateIds)
      : Promise.resolve({ ownerFriendIds: new Set<string>(), botFriendIds: new Set<string>() }),
  ]);
  const refs = new Map<string, PrefetchedScopeInfo>([...(opts?.prefetchedScopeRefs ?? []), ...fetchedRefs]);
  const userById = new Map<string, PrefetchedAgentUser>(opts?.prefetchedUsers);
  for (const u of fetchedUsers) userById.set(u.id, u);
  const replyById = new Map<string, ReplyRef>();
  for (const [k, v] of opts?.prefetchedReplyRefs ?? []) if (v) replyById.set(k, v);
  for (const [k, v] of fetchedReplies) replyById.set(k, v);

  return rows.map((r) => {
    const scope = refs.get(r.channelId);
    if (!scope) throw new Error("Channel identity unavailable");
    const rawEmbeds = parseRawEmbedsArray(r.embeds);
    const decisionCard =
      r.type === DECISION_CARD_MESSAGE_TYPE ? extractDecisionCardFromEmbeds(rawEmbeds).card : undefined;
    const forwardedCard = !decisionCard ? extractForwardedMessageFromEmbeds(rawEmbeds).card : undefined;
    const memoryUpdate =
      !decisionCard && !forwardedCard ? extractBotMemoryUpdateFromEmbeds(rawEmbeds).card : undefined;
    const content: MessageContent = decisionCard
      ? { question: toDecisionCardAgentPayload(decisionCard) }
      : forwardedCard
        ? { text: formatForwardedMessageAgentText(forwardedCard, r.content) }
        : memoryUpdate
          ? { memoryUpdate: toBotMemoryUpdateAgentPayload(memoryUpdate) }
          : { text: r.content };
    const atts = resolvedAtts?.get(r.id);
    if (atts?.length) content.attachments = atts;
    const pages = mergeForwardedPageEmbeds(getAlookPageEmbeds(rawEmbeds), forwardedCard);
    if (pages.length) content.pages = pages;
    const replyTo = r.replyToId ? replyById.get(`${r.channelId}\u0000${r.replyToId}`) : undefined;
    if (replyTo) content.replyTo = replyTo;
    const emitOwnerAuth = opts?.includeOwnerAuth === true && Boolean(botOwnerId);
    const rawOwnerAuth = emitOwnerAuth ? findRawOwnerMessageAuthEmbed(rawEmbeds) : undefined;
    const ownerAuth = emitOwnerAuth && rawOwnerAuth?.envelope?.ownerUserId === botOwnerId
      ? rawOwnerAuth
      : undefined;
    const author = userById.get(r.authorId);
    return {
      seq: formatSeq(r.seq),
      channel: scope.ref,
      sender: formatAgentSender(author, rawEmbeds),
      content,
      ...(scope.isForum ? { hint: `This is a forum post, please reply in ${scope.ref}/${formatSeq(r.seq)}.` } : {}),
      time: r.createdAt,
      ...(botOwnerId
        ? { relation: classifySenderRelation(r.authorId, botOwnerId, author, friendRelations) }
        : {}),
      ...(emitOwnerAuth ? { _authorId: r.authorId } : {}),
      ...(ownerAuth ? { _ownerAuth: ownerAuth } : {}),
    };
  });
}

export async function toAgentMessage(
  db: Database,
  row: RawAgentMessage,
  viewerId: string,
  attachments?: AgentAttachmentRef[],
  prefetchedChannels?: ReadonlyMap<string, PrefetchedScopeChannel>,
  opts?: Omit<ToAgentMessageOptions, "prefetchedChannels">,
): Promise<Message> {
  const map = attachments?.length ? new Map([[row.id, attachments]]) : undefined;
  return (await toAgentMessages(
    db,
    [row],
    viewerId,
    map,
    prefetchedChannels || opts ? { ...opts, ...(prefetchedChannels ? { prefetchedChannels } : {}) } : undefined,
  ))[0]!;
}

export async function getLatestSeqForScope(db: Database, channelId: string): Promise<Seq> {
  const rows = await db
    .select({ lastSeq: communityChannel.lastSeq })
    .from(communityChannel)
    .where(eq(communityChannel.id, channelId));
  return rows[0]?.lastSeq ?? 0;
}

export type AccessVisibleAnchorScope = {
  topLevelServerChannels: VisibleTopLevelChannel[];
  dmAndGroupChannels: ReadableHomeAnchorChannel[];
  anchorChannelIds: string[];
};

export const listAccessVisibleAnchorScopeForUser = (
  db: Database,
  userId: string,
): Promise<AccessVisibleAnchorScope> => discoverAccountAnchorScope(db, userId);

export async function discoverAgentInboxPull(db: Database, botUserId: string) {
  const plan = createBatchPlan();
  const readDiscovery = addAccountDiscoverySlots(plan, db, botUserId, {
    includeThreadOpenerSeq: true,
  });
  const marksSlot = plan.add(buildUserMarkAnchorsQuery(db, botUserId));
  const res = await plan.execute(db);
  const { discovery } = readDiscovery(res);
  const anchorSet = new Set([
    ...discovery.visibleTopLevelChannels.map((ch) => ch.id),
    ...discovery.dmChannelIds,
    ...discovery.groupDmChannelIds,
  ]);
  const markedCount = res.get(marksSlot).filter((m) => anchorSet.has(m.anchorId)).length;

  const resolvedChannels = new Map<string, PrefetchedScopeChannel>();
  const prefetchedScopeRefs = new Map<string, PrefetchedScopeInfo>();
  const serverHandleById = new Map(
    [...discovery.serverSummaryById.values()].map((s) => [s.id, formatHandle(s.name, s.discriminator)]),
  );
  for (const [id, ch] of discovery.channelById) {
    resolvedChannels.set(id, {
      id: ch.id,
      name: ch.name,
      type: ch.type,
      serverId: ch.serverId,
      parentChannelId: ch.parentChannelId,
      parentMessageId: ch.parentMessageId,
    });
    if (ch.parentChannelId) {
      const parent = discovery.channelById.get(ch.parentChannelId);
      const rootSeq = discovery.parentMessageSeqByThreadId.get(id);
      if (parent && rootSeq !== undefined) {
        const peer = parent.type === "dm" ? discovery.dmPeerByChannelId.get(parent.id) : undefined;
        const info = buildScopeInfo(ch, {
          parent: { id: parent.id, name: parent.name, type: parent.type },
          rootSeq,
          peerSegment: peer ? formatHandle(peer.otherUserName, peer.otherUserDiscriminator) : undefined,
          serverHandle: ch.serverId ? serverHandleById.get(ch.serverId) : undefined,
        });
        if (info) prefetchedScopeRefs.set(id, info);
      }
      continue;
    }
    const peer = ch.type === "dm" ? discovery.dmPeerByChannelId.get(id) : undefined;
    const info = buildScopeInfo(ch, {
      peerSegment: peer ? formatHandle(peer.otherUserName, peer.otherUserDiscriminator) : undefined,
      serverHandle: ch.serverId ? serverHandleById.get(ch.serverId) : undefined,
    });
    if (info) prefetchedScopeRefs.set(id, info);
  }

  const allIds: string[] = [];
  const mentionsIds: string[] = [];
  const addByLevel = (ch: {
    id: string;
    serverId: string | null;
    parentChannelId: string | null;
    type?: string | null;
    defaultNotificationLevel?: string | null;
  }) => {
    const level = resolveEffectiveNotificationLevel(discovery.notificationSettings, ch);
    if (level === "all") allIds.push(ch.id);
    else if (level === "mentions") mentionsIds.push(ch.id);
  };
  for (const id of [
    ...discovery.candidateTopLevelIds,
    ...discovery.candidateDmIds,
    ...discovery.candidateGroupDmIds,
  ]) {
    const ch = discovery.channelById.get(id);
    if (ch && !reachIsParticipantSet(ch.type)) addByLevel(ch);
  }
  for (const th of [...discovery.candidateServerThreads, ...discovery.candidateGroupDmThreads]) {
    const parent = th.parentChannelId ? discovery.channelById.get(th.parentChannelId) : undefined;
    if (parent && "archived" in parent && parent.archived !== 0) continue;
    if (reachIsParticipantSet(th.type)) addByLevel(th);
  }
  return { allIds, mentionsIds, markedCount, resolvedChannels, prefetchedScopeRefs };
}

export async function batchFetchAttachmentsAndAckCursors(
  db: Database,
  botUserId: string,
  messageIds: readonly string[],
  directTargets: ReadonlyArray<{ id: string; channelId: string; createdAt: string; seq: number }>,
) {
  const [attRows] = await runBatchDynamic(db, [
    buildMessageAttachmentsQuery(db, [...new Set(messageIds)]),
    ...buildBumpReadCursorsBatchStatements(db, botUserId, directTargets),
  ]);
  return sortBatchedAttachments(attRows as Awaited<ReturnType<typeof buildMessageAttachmentsQuery>>);
}

async function resolveAgentDeliverableChannelsByPolicy(
  db: Database,
  botUserId: string,
  opts?: {
    accessVisibleChannelIds?: string[];
    anchorScope?: AccessVisibleAnchorScope;
    settings?: NotificationSettingLookup;
    resolvedChannels?: Map<string, PrefetchedScopeChannel>;
  },
): Promise<{ allIds: string[]; mentionsIds: string[] }> {
  const allIds: string[] = [];
  const mentionsIds: string[] = [];
  const pushByLevel = (
    settings: NotificationSettingLookup,
    ch: {
      id: string;
      serverId: string | null;
      parentChannelId: string | null;
      type?: string | null;
      defaultNotificationLevel?: string | null;
    },
  ) => {
    const level = resolveEffectiveNotificationLevel(settings, ch);
    if (level === "all") allIds.push(ch.id);
    else if (level === "mentions") mentionsIds.push(ch.id);
  };

  if (opts?.accessVisibleChannelIds !== undefined) {
    const uniqueVisibleIds = [...new Set(opts.accessVisibleChannelIds)];
    if (uniqueVisibleIds.length === 0) return { allIds, mentionsIds };
    const [typeRows, settings] = await Promise.all([
      db
        .select({
          id: communityChannel.id,
          type: communityChannel.type,
          serverId: communityChannel.serverId,
          parentChannelId: communityChannel.parentChannelId,
          defaultNotificationLevel: communityChannel.defaultNotificationLevel,
        })
        .from(communityChannel)
        .where(
          and(
            inArray(communityChannel.id, jsonTextSet(db, uniqueVisibleIds)),
            eq(communityChannel.archived, 0),
          ),
        ),
      opts.settings
        ? Promise.resolve(opts.settings)
        : loadUserNotificationSettingLookup(db, botUserId, { includeServerDefaults: true }),
    ]);
    const narrowIds = typeRows.filter((r) => reachIsParticipantSet(r.type)).map((r) => r.id);
    const notifiedSet =
      narrowIds.length > 0
        ? new Set(await listParticipatingThreadIds(db, narrowIds, botUserId))
        : new Set<string>();
    const narrowSet = new Set(narrowIds);
    for (const ch of typeRows) {
      if (narrowSet.has(ch.id) && !notifiedSet.has(ch.id)) continue;
      pushByLevel(settings, ch);
    }
    return { allIds, mentionsIds };
  }

  if (!opts?.anchorScope && !opts?.settings) {
    const discovered = await discoverAgentInboxPull(db, botUserId);
    if (opts?.resolvedChannels) {
      for (const [id, ch] of discovered.resolvedChannels) opts.resolvedChannels.set(id, ch);
    }
    return { allIds: discovered.allIds, mentionsIds: discovered.mentionsIds };
  }

  const [anchorScope, settings] = await Promise.all([
    opts.anchorScope ? Promise.resolve(opts.anchorScope) : listAccessVisibleAnchorScopeForUser(db, botUserId),
    opts.settings
      ? Promise.resolve(opts.settings)
      : loadUserNotificationSettingLookup(db, botUserId, { includeServerDefaults: true }),
  ]);
  if (anchorScope.anchorChannelIds.length === 0) return { allIds, mentionsIds };

  const recordChannel = (ch: {
    id: string;
    name?: string | null;
    type: string | null;
    serverId: string | null;
    parentChannelId: string | null;
    parentMessageId?: string | null;
  }) => {
    if (opts.resolvedChannels && ch.name !== undefined) {
      opts.resolvedChannels.set(ch.id, {
        id: ch.id,
        name: ch.name,
        type: ch.type,
        serverId: ch.serverId,
        parentChannelId: ch.parentChannelId,
        parentMessageId: ch.parentMessageId ?? null,
      });
    }
  };
  const nonThreadLevelById = new Map<string, "all" | "mentions">();
  for (const ch of [...anchorScope.topLevelServerChannels, ...anchorScope.dmAndGroupChannels]) {
    recordChannel(ch);
    if ("archived" in ch && ch.archived !== 0) continue;
    if (reachIsParticipantSet(ch.type)) continue;
    const level = resolveEffectiveNotificationLevel(settings, ch);
    if (level === "all" || level === "mentions") nonThreadLevelById.set(ch.id, level);
  }
  const visibleParentIds = [
    ...anchorScope.topLevelServerChannels.filter((c) => c.archived === 0).map((c) => c.id),
    ...anchorScope.dmAndGroupChannels.filter((c) => c.type === "group_dm" || c.type === "dm").map((c) => c.id),
  ];
  const [candidateNonThreadIds, candidateThreads] = await batchUnreadCandidatesAndThreads(
    db,
    botUserId,
    [...nonThreadLevelById.keys()],
    visibleParentIds,
    { unarchivedOnly: true },
  );
  for (const id of candidateNonThreadIds) {
    (nonThreadLevelById.get(id) === "all" ? allIds : mentionsIds).push(id);
  }
  for (const ch of candidateThreads) {
    recordChannel(ch);
    if (reachIsParticipantSet(ch.type)) pushByLevel(settings, ch);
  }
  return { allIds, mentionsIds };
}

const agentUnreadMessageWindow = or(
  and(
    or(isNotNull(accountChannelCursor.readMessageId), sql`COALESCE(${accountChannelCursor.floorSeq}, 0) > 0`),
    eq(communityMessage.channelId, communityChannel.id),
    isNull(communityMessage.deletedAt),
    nonSystemAgentMessage,
    sql`${communityMessage.seq} > MAX(COALESCE(${accountChannelCursor.readSeq}, 0), COALESCE(${accountChannelCursor.floorSeq}, 0))`,
    channelJoinBaselinePostFilter,
  ),
  and(
    isNull(accountChannelCursor.readMessageId),
    sql`COALESCE(${accountChannelCursor.floorSeq}, 0) = 0`,
    eq(communityMessage.channelId, communityChannel.id),
    isNull(communityMessage.deletedAt),
    nonSystemAgentMessage,
    sql`+${communityMessage.seq} > 0`,
    channelJoinBaselineGuard,
  ),
);

function applyPolicyUnread<T extends { leftJoin: any; crossJoin: any; where: any }>(
  db: Database,
  botUserId: string,
  ids: readonly string[],
  mentionsOnly: boolean,
  base: T,
  explicitSeenSeq?: number,
): T {
  const joined = (
    explicitSeenSeq === undefined
      ? base.leftJoin(
          accountChannelCursor,
          and(
            eq(accountChannelCursor.accountId, botUserId),
            eq(accountChannelCursor.channelId, communityChannel.id),
          ),
        )
      : base
  )
    .leftJoin(
      communityChannelMember,
      and(
        sql`${communityChannelMember.channelId} = COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`,
        eq(communityChannelMember.userId, botUserId),
        eq(communityChannelMember.relation, "access"),
      ),
    )
    .leftJoin(
      communityServerMember,
      and(
        eq(communityServerMember.serverId, communityChannel.serverId),
        eq(communityServerMember.userId, botUserId),
      ),
    );
  const chanPred =
    ids.length === 1 && explicitSeenSeq !== undefined
      ? eq(communityChannel.id, ids[0]!)
      : inArray(communityChannel.id, jsonTextSet(db, ids));
  if (mentionsOnly) {
    const conds =
      explicitSeenSeq === undefined
        ? agentMentionUnreadConditions(db, botUserId, ids)
        : [
            chanPred,
            eq(communityMention.userId, botUserId),
            UNREAD_MENTION_SQL,
            eq(communityMention.channelId, communityChannel.id),
            gt(communityMention.messageSeq, explicitSeenSeq),
            eq(communityMessage.id, communityMention.messageId),
            eq(communityMessage.channelId, communityChannel.id),
            isNull(communityMessage.deletedAt),
            nonSystemAgentMessage,
            ne(communityMessage.authorId, botUserId),
            channelJoinBaselineGuard,
          ];
    return joined.crossJoin(communityMention).crossJoin(communityMessage).where(and(...conds));
  }
  return joined
    .crossJoin(communityMessage)
    .where(
      and(
        chanPred,
        ne(communityMessage.authorId, botUserId),
        explicitSeenSeq === undefined
          ? agentUnreadMessageWindow
          : and(
              eq(communityMessage.channelId, communityChannel.id),
              gt(communityMessage.seq, explicitSeenSeq),
              isNull(communityMessage.deletedAt),
              nonSystemAgentMessage,
              channelJoinBaselinePostFilter,
            ),
      ),
    );
}

async function runPolicyGroups<T extends BatchItem<"sqlite"> & PromiseLike<readonly any[]>>(
  db: Database,
  allIds: readonly string[],
  mentionsIds: readonly string[],
  buildQuery: (ids: readonly string[], mentionsOnly: boolean) => T,
): Promise<Array<Awaited<T>[number]>> {
  if (allIds.length > 0 && mentionsIds.length > 0) {
    const [allRows, mentionRows] = await runBatch(db, [
      buildQuery(allIds, false),
      buildQuery(mentionsIds, true),
    ]);
    return [...(allRows as Awaited<T>), ...(mentionRows as Awaited<T>)];
  }
  if (allIds.length > 0) return [...(await buildQuery(allIds, false))];
  if (mentionsIds.length > 0) return [...(await buildQuery(mentionsIds, true))];
  return [];
}

export async function listUnreadMessagesForAgent(
  db: Database,
  botUserId: string,
  opts: {
    max: number;
    visibleChannelIds?: string[];
    anchorScope?: AccessVisibleAnchorScope;
    settings?: NotificationSettingLookup;
    resolvedChannels?: Map<string, PrefetchedScopeChannel>;
    prefetchedAllIds?: string[];
    prefetchedMentionsIds?: string[];
    prefetchedUsers?: Map<string, PrefetchedAgentUser>;
  },
): Promise<RawAgentMessage[]> {
  const { allIds, mentionsIds } =
    opts.prefetchedAllIds !== undefined && opts.prefetchedMentionsIds !== undefined
      ? { allIds: opts.prefetchedAllIds, mentionsIds: opts.prefetchedMentionsIds }
      : await resolveAgentDeliverableChannelsByPolicy(db, botUserId, {
          accessVisibleChannelIds: opts.visibleChannelIds,
          anchorScope: opts.anchorScope,
          settings: opts.settings,
          resolvedChannels: opts.resolvedChannels,
        });
  if (allIds.length === 0 && mentionsIds.length === 0) return [];

  const merged = await runPolicyGroups(db, allIds, mentionsIds, (rawIds, mentionsOnly) => {
    const sortedIds = rawIds.length > 1 ? [...rawIds].sort() : rawIds;
    const base = db
      .select({
        ...SEQ_MESSAGE_COLUMNS,
        authorName: user.name,
        authorDiscriminator: user.discriminator,
        authorIsBot: user.isBot,
        authorOwnerUserId: user.ownerUserId,
      })
      .from(communityChannel);
    return applyPolicyUnread(db, botUserId, sortedIds, mentionsOnly, base)
      .innerJoin(user, eq(user.id, communityMessage.authorId))
      .limit(mentionsOnly ? opts.max * 2 : opts.max);
  });

  const seenMsgIds = new Set<string>();
  const uniqueRows = merged.filter((r) => {
    if (seenMsgIds.has(r.id)) return false;
    seenMsgIds.add(r.id);
    if (opts.prefetchedUsers && !opts.prefetchedUsers.has(r.authorId)) {
      opts.prefetchedUsers.set(r.authorId, {
        id: r.authorId,
        name: r.authorName,
        discriminator: r.authorDiscriminator,
        isBot: r.authorIsBot,
        ownerUserId: r.authorOwnerUserId,
      });
    }
    return true;
  });
  uniqueRows.sort((a, b) =>
    a.channelId === b.channelId ? a.seq - b.seq : a.channelId < b.channelId ? -1 : 1,
  );
  return uniqueRows
    .slice(0, opts.max)
    .map(({ authorName: _n, authorDiscriminator: _d, authorIsBot: _b, authorOwnerUserId: _o, ...rest }) => rest);
}

export async function hasDeliverableUnreadForAgentScope(
  db: Database,
  botUserId: string,
  channelId: string,
  seen: number,
  opts?: { ignoreParticipation?: boolean },
): Promise<boolean> {
  const [typeRows, settings] = await Promise.all([
    db
      .select({
        id: communityChannel.id,
        type: communityChannel.type,
        serverId: communityChannel.serverId,
        parentChannelId: communityChannel.parentChannelId,
        defaultNotificationLevel: communityChannel.defaultNotificationLevel,
        archived: communityChannel.archived,
      })
      .from(communityChannel)
      .where(eq(communityChannel.id, channelId))
      .limit(1),
    loadUserNotificationSettingLookup(db, botUserId, { includeServerDefaults: true }),
  ]);
  const channel = typeRows[0];
  if (!channel || channel.archived) return false;
  const level = resolveEffectiveNotificationLevel(settings, channel);
  if (level !== "all" && level !== "mentions") return false;

  const isMentions = level === "mentions";
  const unreadQuery = applyPolicyUnread(
    db,
    botUserId,
    [channelId],
    isMentions,
    db.select({ seq: communityMessage.seq }).from(communityChannel),
    seen,
  ).limit(1);

  if (opts?.ignoreParticipation || !reachIsParticipantSet(channel.type)) {
    return (await unreadQuery).length > 0;
  }
  const [participating, rows] = await Promise.all([
    listParticipatingThreadIds(db, [channelId], botUserId),
    unreadQuery,
  ]);
  return participating.length > 0 && rows.length > 0;
}

export type InboxSnapshotRow = {
  channelId: string;
  pendingCount: number;
  firstPendingSeq: number;
  latestSeq: number;
  latestSender: string;
  hasMention: boolean;
};

export async function getInboxSnapshotForAgent(
  db: Database,
  botUserId: string,
  opts?: { accessVisibleChannelIds?: string[]; anchorScope?: AccessVisibleAnchorScope },
): Promise<InboxSnapshotRow[]> {
  const { allIds, mentionsIds } = await resolveAgentDeliverableChannelsByPolicy(db, botUserId, {
    accessVisibleChannelIds: opts?.accessVisibleChannelIds,
    anchorScope: opts?.anchorScope,
  });
  if (allIds.length === 0 && mentionsIds.length === 0) return [];

  const runSnapshotGroup = (ids: readonly string[], mentionsOnly: boolean) => {
    const pending = applyPolicyUnread(
      db,
      botUserId,
      ids,
      mentionsOnly,
      db
        .select({
          channelId: communityMessage.channelId,
          pendingCount: (mentionsOnly
            ? sql<number>`COUNT(DISTINCT ${communityMessage.id})`
            : sql<number>`COUNT(*)`
          ).as("pending_count"),
          firstPendingSeq: sql<number>`MIN(${communityMessage.seq})`.as("first_pending_seq"),
          latestSeq: sql<number>`MAX(${communityMessage.seq})`.as("latest_seq"),
          mentionCount: (mentionsOnly
            ? sql<number>`COUNT(DISTINCT CASE WHEN ${communityMention.kind} = 'mention' THEN ${communityMessage.id} END)`
            : sql<number>`SUM(CASE WHEN ${hasDirectMentionSql(botUserId, communityMessage.id)} THEN 1 ELSE 0 END)`
          ).as("mention_count"),
        })
        .from(communityChannel),
    )
      .groupBy(communityMessage.channelId)
      .as("pending_inbox");

    return db
      .select({
        channelId: pending.channelId,
        pendingCount: pending.pendingCount,
        firstPendingSeq: pending.firstPendingSeq,
        latestSeq: pending.latestSeq,
        mentionCount: pending.mentionCount,
        latestEmbeds: communityMessage.embeds,
        sender: { id: user.id, name: user.name, discriminator: user.discriminator },
      })
      .from(pending)
      .innerJoin(
        communityMessage,
        and(
          eq(communityMessage.channelId, pending.channelId),
          eq(communityMessage.seq, pending.latestSeq),
        ),
      )
      .leftJoin(user, eq(user.id, communityMessage.authorId));
  };

  const rows = await runPolicyGroups(db, allIds, mentionsIds, runSnapshotGroup);
  return rows.map((r) => ({
    channelId: r.channelId,
    pendingCount: r.pendingCount,
    firstPendingSeq: r.firstPendingSeq,
    latestSeq: r.latestSeq,
    latestSender: formatAgentSender(
      r.sender?.id ? { name: r.sender.name, discriminator: r.sender.discriminator } : undefined,
      parseRawEmbedsArray(r.latestEmbeds),
    ),
    hasMention: r.mentionCount > 0,
  }));
}

export async function toInboxRows(
  db: Database,
  rows: InboxSnapshotRow[],
  viewerId: string,
) {
  if (rows.length === 0) return [];
  const refs = await resolveScopeRefs(db, rows, viewerId);
  return rows.map((r) => {
    const scope = refs.get(r.channelId);
    if (!scope) throw new Error("Channel identity unavailable");
    const flags: Array<"dm" | "thread" | "mention"> = [];
    if (scope.isDm) flags.push("dm");
    if (scope.isThread) flags.push("thread");
    if (r.hasMention) flags.push("mention");
    return {
      channel: scope.ref,
      pendingCount: r.pendingCount,
      firstPendingSeq: r.firstPendingSeq,
      latestSeq: r.latestSeq,
      latestSender: r.latestSender,
      flags,
    };
  });
}

export function buildAgentLatestUnreadPolicyQuery(
  db: Database,
  botUserId: string,
  ids: readonly string[],
  mentionsOnly: boolean,
) {
  const isDirect = mentionsOnly ? sql<number>`1`.as("is_direct") : resyncDirectAllSql;
  const q = applyPolicyUnread(
    db,
    botUserId,
    ids,
    mentionsOnly,
    db.select({ id: communityMessage.id, createdAt: communityMessage.createdAt, isDirect }).from(communityChannel),
  );
  if (mentionsOnly) return q.orderBy(desc(communityMessage.createdAt)).limit(1);
  return q
    .leftJoin(communityMention, resyncMentionJoinCondition(botUserId))
    .orderBy(desc(sql.raw("is_direct")), desc(communityMessage.createdAt))
    .limit(1);
}

export function buildAgentLatestUnreadPerChannelQuery(
  db: Database, botUserId: string, ids: readonly string[], mentionsOnly: boolean,
) {
  const pending = applyPolicyUnread(
    db, botUserId, ids, mentionsOnly,
    db.select({ channelId: communityMessage.channelId, latestSeq: sql<number>`MAX(${communityMessage.seq})`.as("latest_seq") })
      .from(communityChannel),
  ).groupBy(communityMessage.channelId).as("latest_per_ch");
  return db
    .select({ id: communityMessage.id, channelId: communityMessage.channelId, createdAt: communityMessage.createdAt })
    .from(pending)
    .innerJoin(communityMessage, and(eq(communityMessage.channelId, pending.channelId), eq(communityMessage.seq, pending.latestSeq)));
}

export async function getLatestUnreadMessageForAgent(
  db: Database,
  botUserId: string,
  opts?: { accessVisibleChannelIds?: string[]; anchorScope?: AccessVisibleAnchorScope; settings?: NotificationSettingLookup },
): Promise<{ messageId: string; extraMessageIds?: string[] } | null> {
  const resolvedChannels = new Map<string, PrefetchedScopeChannel>();
  const { allIds, mentionsIds } = await resolveAgentDeliverableChannelsByPolicy(db, botUserId, { ...opts, resolvedChannels });
  if (allIds.length === 0 && mentionsIds.length === 0) return null;
  const isDmChild = (id: string) => {
    const p = resolvedChannels.get(id)?.parentChannelId;
    return Boolean(p && resolvedChannels.get(p)?.type === "dm");
  };
  const [mainRows, dmRows] = await Promise.all([
    runPolicyGroups(
      db, allIds.filter((id) => !isDmChild(id)), mentionsIds.filter((id) => !isDmChild(id)),
      (ids, mentionsOnly) => buildAgentLatestUnreadPolicyQuery(db, botUserId, ids, mentionsOnly),
    ),
    runPolicyGroups(
      db, allIds.filter(isDmChild), mentionsIds.filter(isDmChild),
      (ids, mentionsOnly) => buildAgentLatestUnreadPerChannelQuery(db, botUserId, ids, mentionsOnly),
    ),
  ]);
  return pickResyncWakeMessageIds(mainRows, dmRows);
}

import { getAlookPageEmbeds } from "../../../community/page";

import { eq, and, or, inArray, isNotNull, isNull, gt, lt, ne, asc, desc, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import {
  communityMessage,
  communityMention,
  communityChannel,
  communityChannelMember,
  communityServerMember,
  communityServer,
  communityReadState,
  communityMessageSeq,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatch } from "../../batch";
import {
  formatCanonicalRef,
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
  extractForwardedMessageFromEmbeds, formatForwardedMessageAgentText,
  mergeForwardedPageEmbeds,
} from "../../../community/forward";
import { formatHandle } from "../../../lib/discriminator";
import {
  listVisibleTopLevelChannelsForUser,
  type VisibleTopLevelChannel,
} from "./channel";
import {
  listReadableDmAndGroupAnchorChannelsForUser,
  type ReadableHomeAnchorChannel,
} from "./dm";
import {
  batchUnreadCandidatesAndThreads,
} from "./inbox";
import { agentMentionUnreadConditions } from "./inbox-unread-helpers";
import { listParticipatingThreadIds } from "./thread";
import { reachIsParticipantSet, type StoredChannelType } from "../../../lib/community-roles";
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
  formatAgentSender,
  resolveAgentReplyRefs,
  resolveUnreadNoticeChannel,
  type PrefetchedAgentUser,
  type PrefetchedScopeChannel,
  type PrefetchedScopeInfo,
  type ToAgentMessageOptions,
  type UnreadNoticeChannelHint,
} from "./agent-notice-ref";

export {
  resolveUnreadNoticeChannel,
  type PrefetchedAgentUser,
  type PrefetchedScopeChannel,
  type PrefetchedScopeInfo,
  type ToAgentMessageOptions,
  type UnreadNoticeChannelHint,
};

type RawAgentMessage = {
  id: string;
  authorId: string;
  content: string;
  createdAt: string;
  channelId: string;
  seq: number;
  replyToId: string | null;
  type?: string | null;
  embeds?: unknown;
};

const AGENT_MESSAGE_COLUMNS = {
  id: communityMessage.id,
  authorId: communityMessage.authorId,
  content: communityMessage.content,
  createdAt: communityMessage.createdAt,
  channelId: communityMessage.channelId,
  seq: communityMessage.seq,
  replyToId: communityMessage.replyToId,
  type: communityMessage.type,
  embeds: communityMessage.embeds,
} as const;

type ScopeInfo = PrefetchedScopeInfo;

function chunkedQuery<T>(
  ids: string[],
  run: (batch: string[]) => Promise<T[]>,
  retryRoute?: string,
): Promise<T[]> {
  if (ids.length === 0) return Promise.resolve([]);
  return Promise.all(
    chunk(ids, D1_MAX_IN_PARAMS).map((batch) =>
      retryRoute ? withD1Retry(() => run(batch), { route: retryRoute }) : run(batch)
    )
  ).then((rows) => rows.flat());
}

async function resolveScopeRefs(
  db: Database,
  scopes: Array<{ channelId: string }>,
  viewerId: string,
  prefetchedChannels?: ReadonlyMap<string, PrefetchedScopeChannel>,
): Promise<Map<string, ScopeInfo>> {
  const channelIds = [...new Set(scopes.map((s) => s.channelId))];
  if (channelIds.length === 0) return new Map();

  const prefetchedList: PrefetchedScopeChannel[] = [];
  const missingChannelIds: string[] = [];
  for (const id of channelIds) {
    const cached = prefetchedChannels?.get(id);
    if (cached) prefetchedList.push(cached);
    else missingChannelIds.push(id);
  }

  const fetchedChannels = await chunkedQuery(
    missingChannelIds,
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

  const dmChannelIds = channels.filter((c) => c.type === "dm").map((c) => c.id);
  const knownChannelById = new Map<string, { id: string; name: string | null; type: string | null }>();
  if (prefetchedChannels) {
    for (const [id, ch] of prefetchedChannels) {
      knownChannelById.set(id, { id: ch.id, name: ch.name, type: ch.type });
    }
  }
  for (const ch of channels) {
    knownChannelById.set(ch.id, { id: ch.id, name: ch.name, type: ch.type });
  }
  const uniqueIds = (vals: Array<string | null | undefined>) => [...new Set(vals.filter((x): x is string => !!x))];
  const missingParentChannelIds = uniqueIds(channels.map((c) => c.parentChannelId)).filter((id) => !knownChannelById.has(id));
  const parentMessageIds = uniqueIds(channels.map((c) => c.parentMessageId));
  const serverIds = uniqueIds(channels.map((c) => c.serverId));

  const [dmPeerRows, fetchedParentChannels, servers, parentMessages] = await Promise.all([
    chunkedQuery(
      dmChannelIds,
      (ids) =>
        db
          .select({
            channelId: communityChannelMember.channelId,
            id: user.id,
            name: user.name,
            discriminator: user.discriminator,
          })
          .from(communityChannelMember)
          .innerJoin(user, eq(user.id, communityChannelMember.userId))
          .where(and(
            inArray(communityChannelMember.channelId, ids),
            eq(communityChannelMember.relation, "access"),
            ne(communityChannelMember.userId, viewerId),
          )),
      "community/agent-inbox:dm-peers",
    ),
    chunkedQuery(
      missingParentChannelIds,
      (ids) => db.select({ id: communityChannel.id, name: communityChannel.name, type: communityChannel.type }).from(communityChannel).where(inArray(communityChannel.id, ids)),
      "community/agent-inbox:scope-context",
    ),
    chunkedQuery(
      serverIds,
      (ids) => db.select({ id: communityServer.id, name: communityServer.name, discriminator: communityServer.discriminator }).from(communityServer).where(inArray(communityServer.id, ids)),
      "community/agent-inbox:scope-context",
    ),
    chunkedQuery(
      parentMessageIds,
      (ids) => db.select({ id: communityMessage.id, seq: communityMessage.seq }).from(communityMessage).where(inArray(communityMessage.id, ids)),
      "community/agent-inbox:scope-context",
    ),
  ]);

  const peerByDmChannel = new Map<string, { id: string; name: string; discriminator: string }>();
  for (const row of dmPeerRows) {
    if (!peerByDmChannel.has(row.channelId)) {
      peerByDmChannel.set(row.channelId, { id: row.id, name: row.name, discriminator: row.discriminator });
    }
  }
  const parentChannelById = new Map(knownChannelById);
  for (const c of fetchedParentChannels) parentChannelById.set(c.id, c);
  const serverHandleById = new Map(servers.map((s) => [s.id, formatHandle(s.name, s.discriminator)]));
  const parentSeqById = new Map(parentMessages.map((m) => [m.id, m.seq]));

  const out = new Map<string, ScopeInfo>();
  for (const ch of channels) {
    const storedType = (ch.type ?? "text") as StoredChannelType;
    const isDm = storedType === "dm";
    let peerSegment: string | undefined;
    if (isDm) {
      const peer = peerByDmChannel.get(ch.id);
      if (!peer) throw new Error("DM peer identity unavailable");
      peerSegment = formatHandle(peer.name, peer.discriminator);
    }
    const serverHandle = ch.serverId ? serverHandleById.get(ch.serverId) : undefined;
    const parent = ch.parentChannelId ? parentChannelById.get(ch.parentChannelId) : undefined;
    const rootSeq = ch.parentMessageId ? parentSeqById.get(ch.parentMessageId) : undefined;
    const emitType: StoredChannelType =
      ch.parentChannelId && ch.parentMessageId && parent && rootSeq !== undefined ? "thread" : storedType;
    const ref = formatCanonicalRef({
      type: emitType,
      serverHandle,
      name: ch.name,
      parentName: parent?.name ?? undefined,
      rootSeq,
      peerSegment,
      groupId: storedType === "group_dm" ? ch.id : parent?.type === "group_dm" ? parent.id : undefined,
      workThreadId: storedType === "work_thread" ? ch.id : undefined,
    });
    if (ref === null) throw new Error("Channel identity unavailable");
    out.set(ch.id, { ref, isThread: emitType === "thread", isDm, isForum: storedType === "forum" });
  }
  return out;
}

export async function toAgentMessages(
  db: Database,
  rows: RawAgentMessage[],
  viewerId: string,
  attachmentsByMessageId?: Map<string, AgentAttachmentRef[]> | Promise<Map<string, AgentAttachmentRef[]>>,
  opts?: ToAgentMessageOptions,
): Promise<Message[]> {
  if (rows.length === 0) return [];

  const missingScopes = opts?.prefetchedScopeRefs
    ? rows.filter((r) => !opts.prefetchedScopeRefs!.has(r.channelId))
    : rows;
  const authorIds = [...new Set(rows.map((r) => r.authorId))];
  const missingAuthorIds = opts?.prefetchedUsers
    ? authorIds.filter((id) => !opts.prefetchedUsers!.has(id))
    : authorIds;
  const missingReplyRows = opts?.prefetchedReplyRefs
    ? rows.filter((r) => r.replyToId && !opts.prefetchedReplyRefs!.has(`${r.channelId}\u0000${r.replyToId}`))
    : rows;
  const [fetchedRefs, fetchedUsers, fetchedReplyByMessageId, resolvedAttachments] = await Promise.all([
    missingScopes.length > 0
      ? resolveScopeRefs(db, missingScopes, viewerId, opts?.prefetchedChannels)
      : Promise.resolve(new Map<string, ScopeInfo>()),
    chunkedQuery(missingAuthorIds, (ids) =>
      db.select({ id: user.id, name: user.name, discriminator: user.discriminator }).from(user).where(inArray(user.id, ids))
    ),
    missingReplyRows.some((r) => r.replyToId)
      ? resolveAgentReplyRefs(db, missingReplyRows)
      : Promise.resolve(new Map<string, ReplyRef>()),
    attachmentsByMessageId ? Promise.resolve(attachmentsByMessageId) : Promise.resolve(undefined),
  ]);
  const refs = new Map<string, ScopeInfo>(opts?.prefetchedScopeRefs);
  for (const [k, v] of fetchedRefs) refs.set(k, v);
  const userById = new Map<string, PrefetchedAgentUser>(opts?.prefetchedUsers);
  for (const u of fetchedUsers) userById.set(u.id, u);
  const replyByMessageId = new Map<string, ReplyRef>();
  if (opts?.prefetchedReplyRefs) {
    for (const [k, v] of opts.prefetchedReplyRefs) {
      if (v) replyByMessageId.set(k, v);
    }
  }
  for (const [k, v] of fetchedReplyByMessageId) replyByMessageId.set(k, v);

  return rows.map((r) => {
    const scope = refs.get(r.channelId);
    if (!scope) throw new Error("Channel identity unavailable");
    const channel = scope.ref;
    const atts = resolvedAttachments?.get(r.id);
    const rawEmbeds = parseRawEmbedsArray(r.embeds);
    const sender = formatAgentSender(userById.get(r.authorId), rawEmbeds);
    const decisionCard = r.type === DECISION_CARD_MESSAGE_TYPE ? extractDecisionCardFromEmbeds(rawEmbeds).card : undefined;
    const forwardedCard = !decisionCard ? extractForwardedMessageFromEmbeds(rawEmbeds).card : undefined;
    const memoryUpdate = !decisionCard && !forwardedCard ? extractBotMemoryUpdateFromEmbeds(rawEmbeds).card : undefined;
    const content: MessageContent = decisionCard
      ? { question: toDecisionCardAgentPayload(decisionCard) }
      : forwardedCard
        ? { text: formatForwardedMessageAgentText(forwardedCard, r.content) }
        : memoryUpdate
          ? { memoryUpdate: toBotMemoryUpdateAgentPayload(memoryUpdate) }
          : { text: r.content };
    if (atts && atts.length > 0) content.attachments = atts;
    const pages = mergeForwardedPageEmbeds(getAlookPageEmbeds(rawEmbeds), forwardedCard);
    if (pages.length > 0) content.pages = pages;
    const replyTo = r.replyToId ? replyByMessageId.get(`${r.channelId}\u0000${r.replyToId}`) : undefined;
    if (replyTo) content.replyTo = replyTo;
    return {
      seq: formatSeq(r.seq),
      channel,
      sender,
      content,
      ...(scope.isForum ? { hint: `This is a forum post, please reply in ${channel}/${formatSeq(r.seq)}.` } : {}),
      time: r.createdAt,
    };
  });
}

export async function toAgentMessage(
  db: Database, row: RawAgentMessage, viewerId: string,
  attachments?: AgentAttachmentRef[],
  prefetchedChannels?: ReadonlyMap<string, PrefetchedScopeChannel>,
  opts?: Omit<ToAgentMessageOptions, "prefetchedChannels">,
): Promise<Message> {
  const map = attachments && attachments.length > 0 ? new Map([[row.id, attachments]]) : undefined;
  const mergedOpts: ToAgentMessageOptions | undefined =
    prefetchedChannels || opts ? { ...opts, ...(prefetchedChannels ? { prefetchedChannels } : {}) } : undefined;
  const [msg] = await toAgentMessages(db, [row], viewerId, map, mergedOpts);
  return msg!;
}

export async function getLatestSeqForScope(db: Database, channelId: string): Promise<Seq> {
  const rows = await db
    .select({ nextSeq: communityMessageSeq.nextSeq })
    .from(communityMessageSeq)
    .where(eq(communityMessageSeq.channelId, channelId));
  return rows[0]?.nextSeq ?? 0;
}

export type AccessVisibleAnchorScope = {
  topLevelServerChannels: VisibleTopLevelChannel[];
  dmAndGroupChannels: ReadableHomeAnchorChannel[];
  anchorChannelIds: string[];
};

export async function listAccessVisibleAnchorScopeForUser(
  db: Database,
  userId: string,
): Promise<AccessVisibleAnchorScope> {
  const [topLevelServerChannels, dmAndGroupChannels] = await Promise.all([
    listVisibleTopLevelChannelsForUser(db, userId),
    listReadableDmAndGroupAnchorChannelsForUser(db, userId),
  ]);
  const anchorChannelIds = [
    ...new Set([
      ...topLevelServerChannels.map((c) => c.id),
      ...dmAndGroupChannels.map((c) => c.id),
    ]),
  ];
  return { topLevelServerChannels, dmAndGroupChannels, anchorChannelIds };
}

type AgentChannelsByPolicy = {
  allIds: string[];
  mentionsIds: string[];
};

async function resolveAgentDeliverableChannelsByPolicy(
  db: Database,
  botUserId: string,
  opts?: {
    accessVisibleChannelIds?: string[];
    anchorScope?: AccessVisibleAnchorScope;
    settings?: NotificationSettingLookup;
    resolvedChannels?: Map<string, PrefetchedScopeChannel>;
  }
): Promise<AgentChannelsByPolicy> {
  if (opts?.accessVisibleChannelIds !== undefined) {
    const uniqueVisibleIds = [...new Set(opts.accessVisibleChannelIds)];
    if (uniqueVisibleIds.length === 0) return { allIds: [], mentionsIds: [] };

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
        .where(inArray(communityChannel.id, jsonTextSet(db, uniqueVisibleIds))),
      opts.settings
        ? Promise.resolve(opts.settings)
        : loadUserNotificationSettingLookup(db, botUserId, { includeServerDefaults: true }),
    ]);
    const narrowIds = typeRows
      .filter((r) => reachIsParticipantSet(r.type))
      .map((r) => r.id);
    const notifiedChannelIds =
      narrowIds.length > 0
        ? new Set(await listParticipatingThreadIds(db, narrowIds, botUserId))
        : new Set<string>();
    const narrowSet = new Set(narrowIds);

    const allIds: string[] = [];
    const mentionsIds: string[] = [];
    for (const ch of typeRows) {
      if (narrowSet.has(ch.id) && !notifiedChannelIds.has(ch.id)) continue;
      const level = resolveEffectiveNotificationLevel(settings, ch);
      if (level === "all") allIds.push(ch.id);
      else if (level === "mentions") mentionsIds.push(ch.id);
    }
    return { allIds, mentionsIds };
  }

  const [anchorScope, settings] = await Promise.all([
    opts?.anchorScope ? Promise.resolve(opts.anchorScope) : listAccessVisibleAnchorScopeForUser(db, botUserId),
    opts?.settings
      ? Promise.resolve(opts.settings)
      : loadUserNotificationSettingLookup(db, botUserId, { includeServerDefaults: true }),
  ]);
  if (anchorScope.anchorChannelIds.length === 0) return { allIds: [], mentionsIds: [] };

  const nonThreadLevelById = new Map<string, "all" | "mentions">();
  const readOnlyAnchorIds = new Set<string>();
  for (const ch of anchorScope.topLevelServerChannels) {
    if (ch.permission === "read") readOnlyAnchorIds.add(ch.id);
  }
  for (const ch of [...anchorScope.topLevelServerChannels, ...anchorScope.dmAndGroupChannels]) {
    if (opts?.resolvedChannels && ch.name !== undefined) {
      opts.resolvedChannels.set(ch.id, {
        id: ch.id,
        name: ch.name,
        type: ch.type,
        serverId: ch.serverId,
        parentChannelId: ch.parentChannelId,
        parentMessageId: null,
      });
    }
    if (reachIsParticipantSet(ch.type)) continue;
    const rawLevel = resolveEffectiveNotificationLevel(settings, ch);
    const level = readOnlyAnchorIds.has(ch.id) && rawLevel === "all" ? "mentions" : rawLevel;
    if (level === "all" || level === "mentions") {
      nonThreadLevelById.set(ch.id, level);
    }
  }
  const visibleParentIds = [
    ...anchorScope.topLevelServerChannels.map((c) => c.id),
    ...anchorScope.dmAndGroupChannels.filter((c) => c.type === "group_dm").map((c) => c.id),
  ];

  const [candidateNonThreadIds, candidateThreads] = await batchUnreadCandidatesAndThreads(
    db,
    botUserId,
    [...nonThreadLevelById.keys()],
    visibleParentIds,
  );

  const allIds: string[] = [];
  const mentionsIds: string[] = [];
  for (const id of candidateNonThreadIds) {
    const level = nonThreadLevelById.get(id);
    if (level === "all") allIds.push(id);
    else if (level === "mentions") mentionsIds.push(id);
  }
  for (const ch of candidateThreads) {
    if (opts?.resolvedChannels && ch.name !== undefined && ch.parentMessageId !== undefined) {
      opts.resolvedChannels.set(ch.id, {
        id: ch.id,
        name: ch.name,
        type: ch.type,
        serverId: ch.serverId,
        parentChannelId: ch.parentChannelId,
        parentMessageId: ch.parentMessageId,
      });
    }
    if (!reachIsParticipantSet(ch.type)) continue;
    const rawLevel = resolveEffectiveNotificationLevel(settings, ch);
    const level = ch.parentChannelId && readOnlyAnchorIds.has(ch.parentChannelId) && rawLevel === "all"
      ? "mentions"
      : rawLevel;
    if (level === "all") allIds.push(ch.id);
    else if (level === "mentions") mentionsIds.push(ch.id);
  }
  return { allIds, mentionsIds };
}

const channelJoinBaselineGuard = sql`${communityMessage.createdAt} > COALESCE(${communityChannelMember.addedAt}, ${communityServerMember.joinedAt}, '')`;
const nonSystemAgentMessage = sql`COALESCE(${communityMessage.type}, 'default') != 'system'`;
export const agentUnreadMessageWindow = or(
  and(
    isNotNull(communityReadState.id),
    eq(communityMessage.channelId, communityChannel.id),
    isNull(communityMessage.deletedAt),
    nonSystemAgentMessage,
    sql`${communityMessage.seq} > COALESCE(${communityReadState.lastReadSeq}, 0)`,
    channelJoinBaselineGuard,
  ),
  and(
    isNull(communityReadState.id),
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
): T {
  const joined = base
    .leftJoin(communityReadState, and(eq(communityReadState.userId, botUserId), eq(communityReadState.channelId, communityChannel.id)))
    .leftJoin(communityChannelMember, and(eq(communityChannelMember.channelId, communityChannel.id), eq(communityChannelMember.userId, botUserId), eq(communityChannelMember.relation, "access")))
    .leftJoin(communityServerMember, and(eq(communityServerMember.serverId, communityChannel.serverId), eq(communityServerMember.userId, botUserId)));
  return mentionsOnly
    ? joined
        .crossJoin(communityMention)
        .crossJoin(communityMessage)
        .where(and(...agentMentionUnreadConditions(db, botUserId, ids)))
    : joined
        .crossJoin(communityMessage)
        .where(and(inArray(communityChannel.id, jsonTextSet(db, ids)), ne(communityMessage.authorId, botUserId), agentUnreadMessageWindow));
}

async function runPolicyGroups<T extends BatchItem<"sqlite"> & PromiseLike<readonly any[]>>(
  db: Database,
  allIds: readonly string[],
  mentionsIds: readonly string[],
  buildQuery: (ids: readonly string[], mentionsOnly: boolean) => T,
): Promise<Array<Awaited<T>[number]>> {
  if (allIds.length > 0 && mentionsIds.length > 0) {
    const [allRows, mentionRows] = await runBatch(db, [buildQuery(allIds, false), buildQuery(mentionsIds, true)]);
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
  }
): Promise<RawAgentMessage[]> {
  const { allIds, mentionsIds } = await resolveAgentDeliverableChannelsByPolicy(db, botUserId, {
    accessVisibleChannelIds: opts.visibleChannelIds,
    anchorScope: opts.anchorScope,
    settings: opts.settings,
    resolvedChannels: opts.resolvedChannels,
  });
  if (allIds.length === 0 && mentionsIds.length === 0) return [];

  const merged = await runPolicyGroups(db, allIds, mentionsIds, (ids, mentionsOnly) => {
    const query = applyPolicyUnread(
      db,
      botUserId,
      ids,
      mentionsOnly,
      db.select({
        ...AGENT_MESSAGE_COLUMNS,
        lastReadSeq: sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`.as("last_read_seq"),
      }).from(communityChannel),
    );
    return (mentionsOnly ? query.groupBy(communityMessage.id) : query)
      .orderBy(asc(communityMessage.channelId), asc(communityMessage.seq))
      .limit(opts.max);
  });
  merged.sort((a, b) => (a.channelId === b.channelId ? a.seq - b.seq : a.channelId < b.channelId ? -1 : 1));
  return merged.slice(0, opts.max).map(({ lastReadSeq: _lastReadSeq, ...rest }) => rest);
}

export async function hasDeliverableUnreadForAgentScope(
  db: Database,
  botUserId: string,
  channelId: string,
  seen: number
): Promise<boolean> {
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
      .where(eq(communityChannel.id, channelId))
      .limit(1),
    loadUserNotificationSettingLookup(db, botUserId, { includeServerDefaults: true }),
  ]);
  const channel = typeRows[0];
  if (!channel) return false;

  const level = resolveEffectiveNotificationLevel(settings, channel);
  if (level !== "all" && level !== "mentions") return false;

  const needsParticipation = reachIsParticipantSet(channel.type);
  if (needsParticipation && typeof db.batch !== "function") {
    const participating = await listParticipatingThreadIds(db, [channelId], botUserId);
    if (participating.length === 0) return false;
  }

  const participatingPromise = needsParticipation && typeof db.batch === "function"
    ? listParticipatingThreadIds(db, [channelId], botUserId)
    : null;
  const baseMessageConds = [
    eq(communityMessage.channelId, channelId),
    isNull(communityMessage.deletedAt),
    nonSystemAgentMessage,
    ne(communityMessage.authorId, botUserId),
    channelJoinBaselineGuard,
  ];
  const scopeBase = (
    level === "mentions"
      ? db.select({ seq: communityMessage.seq }).from(communityMention).crossJoin(communityMessage)
      : db.select({ seq: communityMessage.seq }).from(communityMessage)
  )
    .leftJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .leftJoin(communityChannelMember, and(eq(communityChannelMember.channelId, communityMessage.channelId), eq(communityChannelMember.userId, botUserId), eq(communityChannelMember.relation, "access")))
    .leftJoin(communityServerMember, and(eq(communityServerMember.serverId, communityChannel.serverId), eq(communityServerMember.userId, botUserId)));
  const unreadQuery = scopeBase
    .where(and(
      ...(level === "mentions"
        ? [
            eq(communityMention.userId, botUserId),
            eq(communityMention.read, 0),
            eq(communityMention.channelId, channelId),
            gt(communityMention.messageSeq, seen),
            eq(communityMessage.id, communityMention.messageId),
          ]
        : [gt(communityMessage.seq, seen)]),
      ...baseMessageConds,
    ))
    .limit(1);

  if (participatingPromise) {
    const [participating, rows] = await Promise.all([participatingPromise, unreadQuery]);
    return participating.length > 0 && rows.length > 0;
  }

  return (await unreadQuery).length > 0;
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
      db.select({
        channelId: communityMessage.channelId,
        pendingCount: (mentionsOnly ? sql<number>`COUNT(DISTINCT ${communityMessage.id})` : sql<number>`COUNT(*)`).as("pending_count"),
        firstPendingSeq: sql<number>`MIN(${communityMessage.seq})`.as("first_pending_seq"),
        latestSeq: sql<number>`MAX(${communityMessage.seq})`.as("latest_seq"),
        mentionCount: (mentionsOnly
          ? sql<number>`COUNT(DISTINCT CASE WHEN ${communityMention.kind} = 'mention' THEN ${communityMessage.id} END)`
          : sql<number>`SUM(CASE WHEN ${hasDirectMentionSql(botUserId, communityMessage.id)} THEN 1 ELSE 0 END)`).as("mention_count"),
      }).from(communityChannel),
    ).groupBy(communityMessage.channelId).as("pending_inbox");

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
      .innerJoin(communityMessage, and(eq(communityMessage.channelId, pending.channelId), eq(communityMessage.seq, pending.latestSeq)))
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
  viewerId: string
): Promise<Array<{
  channel: string;
  pendingCount: number;
  firstPendingSeq: number;
  latestSeq: number;
  latestSender: string;
  flags: Array<"dm" | "thread" | "mention">;
}>> {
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
  return applyPolicyUnread(
    db,
    botUserId,
    ids,
    mentionsOnly,
    db.select({ id: communityMessage.id, createdAt: communityMessage.createdAt }).from(communityChannel),
  )
    .orderBy(desc(communityMessage.createdAt))
    .limit(1);
}

export async function getLatestUnreadMessageForAgent(
  db: Database,
  botUserId: string,
  opts?: {
    accessVisibleChannelIds?: string[];
    anchorScope?: AccessVisibleAnchorScope;
    settings?: NotificationSettingLookup;
  },
): Promise<{ messageId: string } | null> {
  const { allIds, mentionsIds } = await resolveAgentDeliverableChannelsByPolicy(db, botUserId, {
    accessVisibleChannelIds: opts?.accessVisibleChannelIds,
    anchorScope: opts?.anchorScope,
    settings: opts?.settings,
  });
  if (allIds.length === 0 && mentionsIds.length === 0) return null;

  const winners = await runPolicyGroups(db, allIds, mentionsIds, (ids, mentionsOnly) =>
    buildAgentLatestUnreadPolicyQuery(db, botUserId, ids, mentionsOnly),
  );
  if (winners.length === 0) return null;
  let best = winners[0]!;
  for (const w of winners) if (w.createdAt > best.createdAt) best = w;
  return { messageId: best.id };
}

export async function listMessagesBySeq(
  db: Database,
  target: { channelId: string },
  opts: { before?: Seq; after?: Seq; around?: Seq; limit?: number }
): Promise<{ items: RawAgentMessage[]; hasMore: boolean; latestSeq?: Seq }> {
  const limit = Math.min(opts.limit ?? 50, 200);
  const scopeCond = and(eq(communityMessage.channelId, target.channelId), isNull(communityMessage.deletedAt), nonSystemAgentMessage);
  const excludeSentinel = gt(communityMessage.seq, 0);
  const selectSeq = (cond: SQL | undefined, order?: SQL, rowLimit?: number) => {
    const q = db.select(AGENT_MESSAGE_COLUMNS).from(communityMessage).where(cond);
    const ordered = order ? q.orderBy(order) : q;
    return rowLimit !== undefined ? ordered.limit(rowLimit) : ordered;
  };
  const pageLatestSeq = (list: RawAgentMessage[]) => (list.length > 0 ? list[list.length - 1]!.seq : undefined);

  if (opts.around !== undefined) {
    const maxBeforeLimit = Math.floor(limit / 2);
    const maxAfterLimit = limit - maxBeforeLimit;
    const [at, before, after] = await runBatch(db, [
      selectSeq(and(scopeCond, excludeSentinel, eq(communityMessage.seq, opts.around))),
      selectSeq(and(scopeCond, excludeSentinel, lt(communityMessage.seq, opts.around)), desc(communityMessage.seq), maxBeforeLimit + 1),
      selectSeq(and(scopeCond, gt(communityMessage.seq, Math.max(0, opts.around))), asc(communityMessage.seq), maxAfterLimit + 1),
    ]);
    const includesAnchor = at.length > 0;
    const beforeLimit = Math.floor((limit - (includesAnchor ? 1 : 0)) / 2);
    const afterLimit = limit - (includesAnchor ? 1 : 0) - beforeLimit;
    const items = [...before.slice(0, beforeLimit).reverse(), ...at, ...after.slice(0, afterLimit)];
    return { items, hasMore: before.length > beforeLimit || after.length > afterLimit, latestSeq: pageLatestSeq(items) };
  }

  let items: RawAgentMessage[];
  if (opts.after !== undefined) {
    items = await selectSeq(and(scopeCond, gt(communityMessage.seq, Math.max(0, opts.after))), asc(communityMessage.seq), limit + 1);
  } else {
    const cond = opts.before !== undefined
      ? and(scopeCond, excludeSentinel, lt(communityMessage.seq, opts.before))
      : and(scopeCond, excludeSentinel);
    items = await selectSeq(cond, desc(communityMessage.seq), limit + 1);
    items.reverse();
  }

  const hasMore = items.length > limit;
  if (hasMore) {
    items = opts.after !== undefined ? items.slice(0, limit) : items.slice(items.length - limit);
  }
  return { items, hasMore, latestSeq: pageLatestSeq(items) };
}

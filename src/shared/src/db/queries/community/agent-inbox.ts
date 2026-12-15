import { getAlookPageEmbeds } from "../../../community/page";

import { eq, and, or, inArray, isNotNull, isNull, gt, lt, ne, asc, desc, sql } from "drizzle-orm";
import {
  communityMessage,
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
  type ChannelRef,
} from "../../../community/cli-contract";
import {
  DECISION_CARD_MESSAGE_TYPE,
  extractDecisionCardFromEmbeds,
  parseRawEmbedsArray,
  toDecisionCardAgentPayload,
} from "../../../community/decision-card";
import {
  extractForwardedMessageFromEmbeds,
  formatForwardedMessageAgentText,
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
import { listParticipatingThreadIds } from "./thread";
import { getMessagesByIdsInChannels } from "./message";
import { reachIsParticipantSet, type StoredChannelType } from "../../../lib/community-roles";
import { chunk, D1_MAX_IN_PARAMS } from "../chunk";
import { jsonTextSet } from "../json-set";
import { withD1Retry } from "../../resilience";
import {
  hasAttentionSql,
  hasDirectMentionSql,
  loadUserNotificationSettingLookup,
  resolveEffectiveNotificationLevel,
  type NotificationSettingLookup,
} from "./notification-eligibility";

export type PrefetchedScopeChannel = {
  id: string;
  name: string | null;
  type: string | null;
  serverId: string | null;
  parentChannelId: string | null;
  parentMessageId: string | null;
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

export type PrefetchedScopeInfo = { ref: string; isThread: boolean; isDm: boolean; isForum: boolean };
export type PrefetchedAgentUser = { id: string; name: string; discriminator: string };
type ScopeInfo = PrefetchedScopeInfo;

/**
 * Batch-resolve a set of channel ids into their `ChannelRef` path strings —
 * the shared plumbing behind `toAgentMessages` (per-message refs) AND
 * `getInboxSnapshotForAgent` (per-scope `InboxRow.channel` + `thread`/`dm`
 * flags), so both hydrate refs identically. Keyed by `channelId`. A DM
 * (type=dm, server_id NULL) resolves to `/.dm/<peer#0042>` using the OTHER
 * relation='access' member relative to `viewerId`.
 */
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

  // Chunk the `inArray` for D1's 100-param limit — a page of up to 201 agent
  // messages can span >100 distinct channels; no order/limit → concat.
  const fetchedChannels = missingChannelIds.length > 0
    ? (
        await Promise.all(
          chunk(missingChannelIds, D1_MAX_IN_PARAMS).map((ids) =>
            withD1Retry(() => db
              .select({
                id: communityChannel.id,
                name: communityChannel.name,
                type: communityChannel.type,
                serverId: communityChannel.serverId,
                parentChannelId: communityChannel.parentChannelId,
                parentMessageId: communityChannel.parentMessageId,
              })
              .from(communityChannel)
              .where(inArray(communityChannel.id, ids)), { route: "community/agent-inbox:scope-channels" })
          )
        )
      ).flat()
    : [];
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
  const parentChannelIds = [
    ...new Set(channels.map((c) => c.parentChannelId).filter((x): x is string => !!x)),
  ];
  const missingParentChannelIds = parentChannelIds.filter((id) => !knownChannelById.has(id));
  const parentMessageIds = [
    ...new Set(channels.map((c) => c.parentMessageId).filter((x): x is string => !!x)),
  ];
  const serverIds = [...new Set(channels.map((c) => c.serverId).filter((x): x is string => !!x))];

  const chunkedIn = <T>(
    ids: string[],
    run: (batch: string[]) => Promise<T[]>
  ): Promise<T[]> =>
    ids.length
      ? Promise.all(
          chunk(ids, D1_MAX_IN_PARAMS).map((batch) =>
            withD1Retry(() => run(batch), { route: "community/agent-inbox:scope-context" })
          )
        ).then((r) => r.flat())
      : Promise.resolve([]);

  const resolveDmPeers = async () => {
    if (dmChannelIds.length === 0) {
      return new Map<string, { id: string; name: string; discriminator: string }>();
    }
    const dmPeerRows = (
      await Promise.all(
        chunk(dmChannelIds, D1_MAX_IN_PARAMS).map((ids) =>
          withD1Retry(() => db
            .select({
              channelId: communityChannelMember.channelId,
              id: user.id,
              name: user.name,
              discriminator: user.discriminator,
            })
            .from(communityChannelMember)
            .innerJoin(user, eq(user.id, communityChannelMember.userId))
            .where(
              and(
                inArray(communityChannelMember.channelId, ids),
                eq(communityChannelMember.relation, "access"),
                ne(communityChannelMember.userId, viewerId)
              )
            ), { route: "community/agent-inbox:dm-peers" })
        )
      )
    ).flat();
    const peerByDmChannel = new Map<string, { id: string; name: string; discriminator: string }>();
    for (const row of dmPeerRows) {
      if (!peerByDmChannel.has(row.channelId)) {
        peerByDmChannel.set(row.channelId, { id: row.id, name: row.name, discriminator: row.discriminator });
      }
    }
    return peerByDmChannel;
  };

  const [peerByDmChannel, fetchedParentChannels, servers, parentMessages] = await Promise.all([
    resolveDmPeers(),
    chunkedIn(missingParentChannelIds, (ids) =>
      db
        .select({ id: communityChannel.id, name: communityChannel.name, type: communityChannel.type })
        .from(communityChannel)
        .where(inArray(communityChannel.id, ids))
    ),
    chunkedIn(serverIds, (ids) =>
      db.select({ id: communityServer.id, name: communityServer.name, discriminator: communityServer.discriminator }).from(communityServer).where(inArray(communityServer.id, ids))
    ),
    chunkedIn(parentMessageIds, (ids) =>
      db.select({ id: communityMessage.id, seq: communityMessage.seq }).from(communityMessage).where(inArray(communityMessage.id, ids))
    ),
  ]);

  const parentChannelById = new Map(knownChannelById);
  for (const c of fetchedParentChannels) {
    parentChannelById.set(c.id, c);
  }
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
    // A thread is a `parent`-anchored child carrying a `parentMessageId` (→
    // root seq). Only emit "thread" once that root seq actually resolved —
    // otherwise fall through to the raw stored type (degrades to the
    // "unresolvable" sentinel below via formatCanonicalRef returning null).
    const emitType: StoredChannelType =
      ch.parentChannelId && ch.parentMessageId && parent && rootSeq !== undefined
        ? "thread"
        : storedType;
    const ref = formatCanonicalRef({
      type: emitType,
      serverHandle,
      name: ch.name,
      parentName: parent?.name ?? undefined,
      rootSeq,
      peerSegment,
      groupId: storedType === "group_dm" ? ch.id : parent?.type === "group_dm" ? parent.id : undefined,
    });
    // Scope identity is required for delivery. A fabricated sentinel would look
    // like a route to downstream tokenizers while leaking an internal id, and a
    // skipped row would violate never-drop. Fail the whole batch so its cursor
    // is not advanced and the owed message can be retried after data repair.
    if (ref === null) throw new Error("Channel identity unavailable");
    out.set(ch.id, {
      ref,
      isThread: emitType === "thread",
      isDm,
      isForum: storedType === "forum",
    });
  }
  return out;
}

function scopeRefKey(scope: { channelId: string }): string {
  return scope.channelId;
}

/**
 * Batch-hydrate raw message rows into wire `Message`s. `viewerId` is
 * required to resolve DM peer segments — `/.dm/<peer>` is always the OTHER
 * party relative to whichever bot identity is being served (every route
 * that returns messages serves exactly one bot identity per call, so this
 * is unambiguous). No `id` field is ever included on the wire — messages
 * are addressed by channel + seq only (contract doc, `community-cli-contract.ts`).
 */
export type ToAgentMessageOptions = {
  prefetchedChannels?: ReadonlyMap<string, PrefetchedScopeChannel>;
  prefetchedScopeRefs?: ReadonlyMap<string, PrefetchedScopeInfo>;
  prefetchedUsers?: ReadonlyMap<string, PrefetchedAgentUser>;
  prefetchedReplyRefs?: ReadonlyMap<string, ReplyRef | null>;
};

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
    // Chunk the `inArray` for D1's 100-param limit — a page of up to 201 agent
    // messages can carry >100 distinct authors; no order/limit → concat.
    missingAuthorIds.length > 0
      ? Promise.all(
          chunk(missingAuthorIds, D1_MAX_IN_PARAMS).map((ids) =>
            db
              .select({ id: user.id, name: user.name, discriminator: user.discriminator })
              .from(user)
              .where(inArray(user.id, ids))
          )
        ).then((r) => r.flat())
      : Promise.resolve([]),
    missingReplyRows.some((r) => r.replyToId)
      ? resolveReplyRefs(db, missingReplyRows)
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
    const scope = refs.get(scopeRefKey(r));
    if (!scope) throw new Error("Channel identity unavailable");
    const channel = scope.ref;
    const author = userById.get(r.authorId);
    const sender = author ? `@${formatHandle(author.name, author.discriminator)}` : "Deleted user";
    // Absent (not empty array) when a message has no attachments — smaller
    // wire payload; documented invariant in the plan.
    const atts = resolvedAttachments?.get(r.id);
    const rawEmbeds = parseRawEmbedsArray(r.embeds);
    const decisionCard = r.type === DECISION_CARD_MESSAGE_TYPE
      ? extractDecisionCardFromEmbeds(rawEmbeds).card
      : undefined;
    const forwardedCard = !decisionCard
      ? extractForwardedMessageFromEmbeds(rawEmbeds).card
      : undefined;
    const content: MessageContent = decisionCard
      ? { question: toDecisionCardAgentPayload(decisionCard) }
      : forwardedCard
        ? { text: formatForwardedMessageAgentText(forwardedCard, r.content) }
        : { text: r.content };
    if (atts && atts.length > 0) content.attachments = atts;
    const pages = getAlookPageEmbeds(rawEmbeds);
    if (pages.length > 0) content.pages = pages;
    const replyTo = r.replyToId ? replyByMessageId.get(`${r.channelId}\u0000${r.replyToId}`) : undefined;
    if (replyTo) content.replyTo = replyTo;
    const forumReplyRef = scope.isForum ? `${channel}/${formatSeq(r.seq)}` : null;
    return {
      seq: formatSeq(r.seq),
      channel,
      sender,
      content,
      ...(forumReplyRef
        ? {
            hint: `This is a forum post, please reply in ${forumReplyRef}.`,
          }
        : {}),
      time: r.createdAt,
    };
  });
}

/**
 * Resolve each row's `replyToId` into a `ReplyRef` ({ seq, sender }) — the
 * cited-message preview surfaced inside `content.replyTo`. Scope-first: a
 * `replyToId` is only ever resolved WITHIN its own row's channel/DM (via
 * `getMessagesByIdsInScope`), so a cite can never leak a message from another
 * scope. Rows are grouped by scope and one batch query runs per distinct
 * scope. Targets with `seq <= 0` (legacy sentinel rows) are dropped — they'd
 * otherwise emit a bogus `"#0"`. Returns a map keyed by `replyToId`; a
 * `replyToId` absent from the map (deleted / out-of-scope / seq 0) means the
 * caller omits `replyTo` entirely.
 */
async function resolveReplyRefs(
  db: Database,
  rows: RawAgentMessage[]
): Promise<Map<string, ReplyRef>> {
  const replyIds = new Set<string>();
  const channelIds = new Set<string>();
  for (const r of rows) {
    if (!r.replyToId) continue;
    replyIds.add(r.replyToId);
    channelIds.add(r.channelId);
  }
  if (replyIds.size === 0) return new Map();

  const targets = await getMessagesByIdsInChannels(db, [...replyIds], [...channelIds]);

  const out = new Map<string, ReplyRef>();
  for (const t of targets) {
    if (t.seq <= 0 || Boolean(t.deletedAt)) continue;
    out.set(`${t.channelId}\u0000${t.id}`, {
      seq: formatSeq(t.seq),
      sender: `@${formatHandle(t.authorName, t.discriminator)}`,
    });
  }
  return out;
}

/**
 * Strict single-scope ref resolver for `UnreadNotice.channel`
 * (`buildUnreadWakeCommand`, minimal-wake-queue-unread-notice plan §4).
 * A wake command's notice channel must NEVER be a placeholder — a missing
 * channel, missing DM, missing parent
 * channel, or missing parent message for a thread all resolve to `null` so
 * the caller treats it as `notice_channel_unresolvable` (ack/skip) rather
 * than waking an agent with a bogus ref it can't `inboxPull` against.
 */
export type UnreadNoticeChannelHint = PrefetchedScopeChannel;

export async function resolveUnreadNoticeChannel(
  db: Database,
  scope: { channelId: string; channel?: UnreadNoticeChannelHint },
  botUserId?: string
): Promise<ChannelRef | null> {
  const ch = scope.channel && scope.channel.id === scope.channelId
    ? scope.channel
    : (await db
        .select({
          id: communityChannel.id,
          name: communityChannel.name,
          type: communityChannel.type,
          serverId: communityChannel.serverId,
          parentChannelId: communityChannel.parentChannelId,
          parentMessageId: communityChannel.parentMessageId,
        })
        .from(communityChannel)
        .where(eq(communityChannel.id, scope.channelId))
        .limit(1))[0];
  if (!ch) return null;

  // Same single canonical-ref emitter as `resolveScopeRefs` (B1): this function
  // does the I/O to gather the addressing context (DM peer, thread parent+root,
  // forum parent, server name), then hands it to `formatCanonicalRef` to pick
  // the ref SHAPE from the addressing trait. Its stricter no-placeholder
  // contract (see doc comment: a missing field is `notice_channel_unresolvable`,
  // never a bogus ref) matches the emitter's `null`-on-missing-field return —
  // so any unresolved piece below returns null exactly as before.
  const storedType = (ch.type ?? "text") as StoredChannelType;

  // DM channel — the notice ref is `/.dm/<peer#0042>`, the OTHER access member.
  if (storedType === "dm") {
    if (!botUserId) return null;
    const peerRows = await db
      .select({ name: user.name, discriminator: user.discriminator })
      .from(communityChannelMember)
      .innerJoin(user, eq(user.id, communityChannelMember.userId))
      .where(
        and(
          eq(communityChannelMember.channelId, ch.id),
          eq(communityChannelMember.relation, "access"),
          ne(communityChannelMember.userId, botUserId)
        )
      )
      .limit(1);
    const peer = peerRows[0];
    if (!peer) return null;
    return formatCanonicalRef({ type: "dm", peerSegment: formatHandle(peer.name, peer.discriminator) });
  }

  if (storedType === "group_dm") {
    return formatCanonicalRef({ type: "group_dm", groupId: ch.id });
  }

  if (ch.parentChannelId && ch.parentMessageId) {
    const [parentRows, rootRows, prefetchedServerHandle] = await Promise.all([
      db
        .select({ id: communityChannel.id, type: communityChannel.type, name: communityChannel.name, serverId: communityChannel.serverId })
        .from(communityChannel)
        .where(eq(communityChannel.id, ch.parentChannelId))
        .limit(1),
      db
        .select({ seq: communityMessage.seq })
        .from(communityMessage)
        .where(eq(communityMessage.id, ch.parentMessageId))
        .limit(1),
      ch.serverId ? getServerHandle(db, ch.serverId) : Promise.resolve(null),
    ]);
    const parent = parentRows[0];
    const root = rootRows[0];
    if (!parent || !root) return null;
    if (parent.type === "group_dm") {
      return formatCanonicalRef({ type: "thread", groupId: parent.id, rootSeq: root.seq });
    }
    if (!parent.serverId) return null;
    const serverHandle = parent.serverId === ch.serverId
      ? prefetchedServerHandle
      : await getServerHandle(db, parent.serverId);
    if (!serverHandle) return null;
    return formatCanonicalRef({ type: "thread", serverHandle, parentName: parent.name, rootSeq: root.seq });
  }

  if (!ch.serverId) return null;
  const serverHandle = await getServerHandle(db, ch.serverId);
  if (!serverHandle) return null;
  return formatCanonicalRef({ type: storedType, serverHandle, name: ch.name ?? undefined });
}

async function getServerHandle(db: Database, serverId: string): Promise<string | null> {
  const rows = await db
    .select({ name: communityServer.name, discriminator: communityServer.discriminator })
    .from(communityServer)
    .where(eq(communityServer.id, serverId))
    .limit(1);
  return rows[0] ? formatHandle(rows[0].name, rows[0].discriminator) : null;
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

/**
 * The counter's `next_seq` holds the most recently issued value (NOT "the
 * next value to hand out" despite the column name) — 0 if no message has
 * ever been sent in this scope. Used by the `send` route's alignment gate.
 */
export async function getLatestSeqForScope(db: Database, channelId: string): Promise<Seq> {
  const rows = await db
    .select({ nextSeq: communityMessageSeq.nextSeq })
    .from(communityMessageSeq)
    .where(eq(communityMessageSeq.channelId, channelId));
  return rows[0]?.nextSeq ?? 0;
}

/**
 * Effective allowed channel-id set for a bot: visible channels MINUS child
 * threads where it holds no `community_channel_member(relation='notify')`
 * row. Pushes the notification-set narrowing into a pre-computed set so it can join the
 * message SQL as a single `inArray` predicate — the old shape did the
 * narrowing as a JS post-filter AFTER `.limit(max)`, which silently
 * collapsed a page of non-notified rows to `[]` (breaking `hasMore` in
 * `inboxPull`) and could return `null` from `getLatestUnreadMessageForAgent`
 * when older notified unread existed outside the top-N-by-createdAt
 * candidate window.
 */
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
      if (ch.type === "work_thread" || (narrowSet.has(ch.id) && !notifiedChannelIds.has(ch.id))) continue;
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

/**
 * Bounded unread message predicate paired with `CROSS JOIN community_message`
 * after `community_read_state`, `community_channel_member`, and
 * `community_server_member`:
 * - With a read cursor (`rs.id IS NOT NULL`), seeks `idx_message_channel_seq(channel_id=? AND seq>?)`.
 * - Without a read cursor (`rs.id IS NULL`), seeks `idx_message_channel_created(channel_id=? AND created_at>?)`
 *   using the join baseline (with `+seq > 0` keeping the created_at index choice while filtering seq=0).
 */
export const agentUnreadMessageWindow = or(
  and(
    isNotNull(communityReadState.id),
    eq(communityMessage.channelId, communityChannel.id),
    isNull(communityMessage.deletedAt),
    sql`${communityMessage.seq} > COALESCE(${communityReadState.lastReadSeq}, 0)`,
    channelJoinBaselineGuard,
  ),
  and(
    isNull(communityReadState.id),
    eq(communityMessage.channelId, communityChannel.id),
    isNull(communityMessage.deletedAt),
    sql`+${communityMessage.seq} > 0`,
    channelJoinBaselineGuard,
  ),
);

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
  const { allIds, mentionsIds } = await resolveAgentDeliverableChannelsByPolicy(
    db,
    botUserId,
    {
      accessVisibleChannelIds: opts.visibleChannelIds,
      anchorScope: opts.anchorScope,
      settings: opts.settings,
      resolvedChannels: opts.resolvedChannels,
    }
  );
  if (allIds.length === 0 && mentionsIds.length === 0) return [];

  const runPolicyGroup = (ids: string[], mentionsOnly: boolean) =>
    db
      .select({
        ...AGENT_MESSAGE_COLUMNS,
        lastReadSeq: sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`.as("last_read_seq"),
      })
      .from(communityChannel)
      .leftJoin(
        communityReadState,
        and(
          eq(communityReadState.userId, botUserId),
          eq(communityReadState.channelId, communityChannel.id)
        )
      )
      .leftJoin(
        communityChannelMember,
        and(
          eq(communityChannelMember.channelId, communityChannel.id),
          eq(communityChannelMember.userId, botUserId),
          eq(communityChannelMember.relation, "access")
        )
      )
      .leftJoin(
        communityServerMember,
        and(
          eq(communityServerMember.serverId, communityChannel.serverId),
          eq(communityServerMember.userId, botUserId)
        )
      )
      .crossJoin(communityMessage)
      .where(
        and(
          inArray(communityChannel.id, jsonTextSet(db, ids)),
          ne(communityMessage.authorId, botUserId),
          agentUnreadMessageWindow,
          ...(mentionsOnly ? [hasAttentionSql(botUserId, communityMessage.id)] : []),
        )
      )
      .orderBy(asc(communityMessage.channelId), asc(communityMessage.seq))
      .limit(opts.max);

  const [allRows, mentionRows] = allIds.length > 0 && mentionsIds.length > 0
    ? await runBatch(db, [runPolicyGroup(allIds, false), runPolicyGroup(mentionsIds, true)])
    : [
        allIds.length > 0 ? await runPolicyGroup(allIds, false) : [],
        mentionsIds.length > 0 ? await runPolicyGroup(mentionsIds, true) : [],
      ];
  const merged = [...allRows, ...mentionRows];
  merged.sort((a, b) =>
    a.channelId === b.channelId
      ? a.seq - b.seq
      : a.channelId < b.channelId
        ? -1
        : 1
  );
  return merged
    .slice(0, opts.max)
    .map(({ lastReadSeq: _lastReadSeq, ...rest }) => rest);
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
  const unreadQuery = db
    .select({ seq: communityMessage.seq })
    .from(communityMessage)
    .leftJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .leftJoin(
      communityChannelMember,
      and(
        eq(communityChannelMember.channelId, communityMessage.channelId),
        eq(communityChannelMember.userId, botUserId),
        eq(communityChannelMember.relation, "access")
      )
    )
    .leftJoin(
      communityServerMember,
      and(
        eq(communityServerMember.serverId, communityChannel.serverId),
        eq(communityServerMember.userId, botUserId)
      )
    )
    .where(
      and(
        eq(communityMessage.channelId, channelId),
        isNull(communityMessage.deletedAt),
        ne(communityMessage.authorId, botUserId),
        gt(communityMessage.seq, seen),
        channelJoinBaselineGuard,
        ...(level === "mentions" ? [hasAttentionSql(botUserId, communityMessage.id)] : []),
      )
    )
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
  const { allIds, mentionsIds } = await resolveAgentDeliverableChannelsByPolicy(
    db,
    botUserId,
    {
      accessVisibleChannelIds: opts?.accessVisibleChannelIds,
      anchorScope: opts?.anchorScope,
    },
  );
  if (allIds.length === 0 && mentionsIds.length === 0) return [];

  const runSnapshotGroup = (ids: string[], mentionsOnly: boolean) => {
    const pending = db
      .select({
        channelId: communityMessage.channelId,
        pendingCount: sql<number>`COUNT(*)`.as("pending_count"),
        firstPendingSeq: sql<number>`MIN(${communityMessage.seq})`.as("first_pending_seq"),
        latestSeq: sql<number>`MAX(${communityMessage.seq})`.as("latest_seq"),
        mentionCount: sql<number>`SUM(CASE WHEN ${hasDirectMentionSql(botUserId, communityMessage.id)} THEN 1 ELSE 0 END)`.as("mention_count"),
      })
      .from(communityChannel)
      .leftJoin(
        communityReadState,
        and(
          eq(communityReadState.userId, botUserId),
          eq(communityReadState.channelId, communityChannel.id)
        )
      )
      .leftJoin(
        communityChannelMember,
        and(
          eq(communityChannelMember.channelId, communityChannel.id),
          eq(communityChannelMember.userId, botUserId),
          eq(communityChannelMember.relation, "access")
        )
      )
      .leftJoin(
        communityServerMember,
        and(
          eq(communityServerMember.serverId, communityChannel.serverId),
          eq(communityServerMember.userId, botUserId)
        )
      )
      .crossJoin(communityMessage)
      .where(
        and(
          inArray(communityChannel.id, jsonTextSet(db, ids)),
          ne(communityMessage.authorId, botUserId),
          agentUnreadMessageWindow,
          ...(mentionsOnly ? [hasAttentionSql(botUserId, communityMessage.id)] : []),
        )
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
        sender: {
          id: user.id,
          name: user.name,
          discriminator: user.discriminator,
        },
      })
      .from(pending)
      .innerJoin(communityMessage, and(
        eq(communityMessage.channelId, pending.channelId),
        eq(communityMessage.seq, pending.latestSeq),
      ))
      .leftJoin(user, eq(user.id, communityMessage.authorId));
  };

  const [allRows, mentionRows] = allIds.length > 0 && mentionsIds.length > 0
    ? await runBatch(db, [runSnapshotGroup(allIds, false), runSnapshotGroup(mentionsIds, true)])
    : [
        allIds.length > 0 ? await runSnapshotGroup(allIds, false) : [],
        mentionsIds.length > 0 ? await runSnapshotGroup(mentionsIds, true) : [],
      ];

  return [...allRows, ...mentionRows].map((r) => ({
    channelId: r.channelId,
    pendingCount: r.pendingCount,
    firstPendingSeq: r.firstPendingSeq,
    latestSeq: r.latestSeq,
    latestSender: r.sender?.id ? `@${formatHandle(r.sender.name, r.sender.discriminator)}` : "Deleted user",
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
    const scope = refs.get(scopeRefKey(r));
    if (!scope) throw new Error("Channel identity unavailable");
    const flags: Array<"dm" | "thread" | "mention"> = [];
    if (scope?.isDm) flags.push("dm");
    if (scope?.isThread) flags.push("thread");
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

/**
 * The single most-recent unread message id for a bot, across ALL its scopes
 * (channels + DMs combined) — feeds `dispatchOneUnreadWake`'s `{ messageId,
 * botUserId }` input for a daemon-initiated wake resync (as opposed to
 * `getInboxSnapshotForAgent`'s per-scope aggregation, which has no single
 * message id to hand back). "Most recent" is by `createdAt`, since `seq` is a
 * per-scope counter and isn't comparable across scopes (see
 * `listUnreadMessagesForAgent`'s doc comment).
 *
 * Visibility rule identical to `listUnreadMessagesForAgent`: the bot must be
 * able to see the channel (`listVisibleChannelIdsForUser`) AND, for child
 * threads, hold a `community_channel_member(relation='notify')` row. Both
 * dimensions are folded into the SQL WHERE via `listAgentAllowedChannelIds`
 * so `LIMIT 1` returns the newest allowed row directly — an earlier shape
 * used a bounded post-filter window that could return `null` when older
 * allowed unread existed outside the top-N-by-createdAt slice. Notification
 * eligibility is applied before `LIMIT 1` too, so a newer muted row cannot
 * obscure an older eligible unread during daemon reconnect resync.
 */
export async function getLatestUnreadMessageForAgent(
  db: Database,
  botUserId: string,
  opts?: {
    accessVisibleChannelIds?: string[];
    anchorScope?: AccessVisibleAnchorScope;
    settings?: NotificationSettingLookup;
  },
): Promise<{ messageId: string } | null> {
  const { allIds, mentionsIds } = await resolveAgentDeliverableChannelsByPolicy(
    db,
    botUserId,
    {
      accessVisibleChannelIds: opts?.accessVisibleChannelIds,
      anchorScope: opts?.anchorScope,
      settings: opts?.settings,
    },
  );
  if (allIds.length === 0 && mentionsIds.length === 0) return null;

  const runPolicyGroup = (ids: string[], mentionsOnly: boolean) =>
    db
      .select({
        id: communityMessage.id,
        createdAt: communityMessage.createdAt,
      })
      .from(communityChannel)
      .leftJoin(
        communityReadState,
        and(
          eq(communityReadState.userId, botUserId),
          eq(communityReadState.channelId, communityChannel.id)
        )
      )
      .leftJoin(
        communityChannelMember,
        and(
          eq(communityChannelMember.channelId, communityChannel.id),
          eq(communityChannelMember.userId, botUserId),
          eq(communityChannelMember.relation, "access")
        )
      )
      .leftJoin(
        communityServerMember,
        and(
          eq(communityServerMember.serverId, communityChannel.serverId),
          eq(communityServerMember.userId, botUserId)
        )
      )
      .crossJoin(communityMessage)
      .where(
        and(
          inArray(communityChannel.id, jsonTextSet(db, ids)),
          ne(communityMessage.authorId, botUserId),
          agentUnreadMessageWindow,
          ...(mentionsOnly ? [hasAttentionSql(botUserId, communityMessage.id)] : []),
        )
      )
      .orderBy(desc(communityMessage.createdAt))
      .limit(1);

  const [allWinners, mentionWinners] = allIds.length > 0 && mentionsIds.length > 0
    ? await runBatch(db, [runPolicyGroup(allIds, false), runPolicyGroup(mentionsIds, true)])
    : [
        allIds.length > 0 ? await runPolicyGroup(allIds, false) : [],
        mentionsIds.length > 0 ? await runPolicyGroup(mentionsIds, true) : [],
      ];
  const winners = [...allWinners, ...mentionWinners];
  if (winners.length === 0) return null;
  let best = winners[0]!;
  for (const w of winners) if (w.createdAt > best.createdAt) best = w;
  return { messageId: best.id };
}

/**
 * Seq-anchored pagination for `read` — the existing `listMessages` orders by
 * `createdAt` and has no `around` support, so this is a dedicated query.
 * Exactly one of `before`/`after`/`around` should be set (validated at the
 * Zod layer); `around` centers the window and ignores the other two.
 */
export async function listMessagesBySeq(
  db: Database,
  target: { channelId: string },
  opts: { before?: Seq; after?: Seq; around?: Seq; limit?: number }
): Promise<{ items: RawAgentMessage[]; hasMore: boolean; latestSeq?: Seq }> {
  const limit = Math.min(opts.limit ?? 50, 200);
  const scopeCond = and(
    eq(communityMessage.channelId, target.channelId),
    isNull(communityMessage.deletedAt),
  );
  const excludeSentinel = gt(communityMessage.seq, 0);

  let items: RawAgentMessage[];
  if (opts.around !== undefined) {
    const maxBeforeLimit = Math.floor(limit / 2);
    const maxAfterLimit = limit - maxBeforeLimit;
    const [at, before, after] = await runBatch(db, [
      db.select(AGENT_MESSAGE_COLUMNS).from(communityMessage).where(and(scopeCond, excludeSentinel, eq(communityMessage.seq, opts.around))),
      db.select(AGENT_MESSAGE_COLUMNS).from(communityMessage).where(and(scopeCond, excludeSentinel, lt(communityMessage.seq, opts.around))).orderBy(desc(communityMessage.seq)).limit(maxBeforeLimit + 1),
      db.select(AGENT_MESSAGE_COLUMNS).from(communityMessage).where(and(scopeCond, gt(communityMessage.seq, Math.max(0, opts.around)))).orderBy(asc(communityMessage.seq)).limit(maxAfterLimit + 1),
    ]);
    const includesAnchor = at.length > 0;
    const beforeLimit = Math.floor((limit - (includesAnchor ? 1 : 0)) / 2);
    const afterLimit = limit - (includesAnchor ? 1 : 0) - beforeLimit;
    const hasMoreBefore = before.length > beforeLimit;
    const hasMoreAfter = after.length > afterLimit;
    items = [...before.slice(0, beforeLimit).reverse(), ...at, ...after.slice(0, afterLimit)];
    return { items, hasMore: hasMoreBefore || hasMoreAfter, latestSeq: items.length > 0 ? items[items.length - 1]!.seq : undefined };
  } else if (opts.after !== undefined) {
    items = await db
      .select(AGENT_MESSAGE_COLUMNS)
      .from(communityMessage)
      .where(and(scopeCond, gt(communityMessage.seq, Math.max(0, opts.after))))
      .orderBy(asc(communityMessage.seq))
      .limit(limit + 1);
  } else if (opts.before !== undefined) {
    items = await db
      .select(AGENT_MESSAGE_COLUMNS)
      .from(communityMessage)
      .where(and(scopeCond, excludeSentinel, lt(communityMessage.seq, opts.before)))
      .orderBy(desc(communityMessage.seq))
      .limit(limit + 1);
    items.reverse();
  } else {
    items = await db
      .select(AGENT_MESSAGE_COLUMNS)
      .from(communityMessage)
      .where(and(scopeCond, excludeSentinel))
      .orderBy(desc(communityMessage.seq))
      .limit(limit + 1);
    items.reverse();
  }

  const hasMore = items.length > limit;
  if (hasMore) {

    if (opts.after !== undefined) items = items.slice(0, limit);
    else items = items.slice(items.length - limit);
  }

  // `Page.latestSeq` is documented as "seq of the newest item in THIS page,
  // for advancing a cursor" (`community-cli-contract.ts`) — not the scope's
  // global latest (that's `getLatestSeqForScope`, a different call for a
  // different purpose: the `send` route's alignment gate). `items` is always
  // seq-ascending by construction above (all four branches sort/reverse to
  // ascending before returning), so the newest item is the last one.
  const latestSeq = items.length > 0 ? items[items.length - 1]!.seq : undefined;

  return { items, hasMore, latestSeq };
}

import { aliasedTable, and, eq, isNull, ne, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  DM_SERVER,
  formatCanonicalRef,
  GROUP_SERVER,
  parseRef,
  WORK_SERVER,
  type ChannelRef,
} from "../cli-contract";
import {
  accountChannelCursor,
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityServer,
  communityServerMember,
} from "../../db/community-schema";
import { communityBotBinding } from "../../db/community-machine-schema";
import { user } from "../../db/schema";
import type { Database } from "../../db";
import { formatHandle, parseNameAndTag } from "../../lib/discriminator";
import { evaluateResolvedAuthRow, type RawAuthChannelRow, type RawChRow } from "./authorize-eval";
import type { KernelResolveInput, KernelResolveResult } from "./types";

const NULL_STR = sql<string | null>`NULL`;

const col = <T>(c: SQLWrapper, a: string) => sql<T>`${c}`.as(a);
const viewerWatermarkCol = (cur: AuthAliases["cur"]) =>
  sql<number | null>`CASE
    WHEN ${cur.accountId} IS NOT NULL
      THEN MAX(COALESCE(${cur.readSeq}, 0), COALESCE(${cur.floorSeq}, 0))
    ELSE NULL
  END`.as("k_viewer_read_seq");

const projectChCols = (t: typeof communityChannel, p: string) => ({
  id: col<string | null>(t.id, `${p}_id`),
  serverId: col<string | null>(t.serverId, `${p}_srv`),
  categoryId: col<string | null>(t.categoryId, `${p}_cat`),
  parentChannelId: col<string | null>(t.parentChannelId, `${p}_pid`),
  parentMessageId: col<string | null>(t.parentMessageId, `${p}_pmid`),
  creatorId: col<string | null>(t.creatorId, `${p}_cr`),
  name: col<string | null>(t.name, `${p}_nm`),
  type: col<string | null>(t.type, `${p}_tp`),
  topic: col<string | null>(t.topic, `${p}_top`),
  position: col<number | null>(t.position, `${p}_pos`),
  createdAt: col<string | null>(t.createdAt, `${p}_ca`),
  archived: col<number | null>(t.archived, `${p}_ar`),
  lastSeq: col<number | null>(t.lastSeq, `${p}_ls`),
  lastVisibleSeq: col<number | null>(t.lastVisibleSeq, `${p}_lvs`),
  lastMessageAt: col<string | null>(t.lastMessageAt, `${p}_lma`),
  messageCount: col<number | null>(t.messageCount, `${p}_mc`),
  postingPolicy: col<string | null>(t.postingPolicy, `${p}_pp`),
  botDefaultPermission: col<string | null>(t.botDefaultPermission, `${p}_bp`),
  defaultNotificationLevel: col<string | null>(t.defaultNotificationLevel, `${p}_dnl`),
});

function makeAuthAliases(prefix: string) {
  return {
    parentCh: aliasedTable(communityChannel, `${prefix}_parent`),
    cat: alias(communityCategory, `${prefix}_cat`),
    srv: alias(communityServer, `${prefix}_srv`),
    sm: alias(communityServerMember, `${prefix}_sm`),
    u: alias(user, `${prefix}_u`),
    bot: alias(communityBotBinding, `${prefix}_bot`),
    bom: alias(communityServerMember, `${prefix}_bom`),
    acc: alias(communityChannelMember, `${prefix}_acc`),
    boa: alias(communityChannelMember, `${prefix}_boa`),
    pn: alias(communityChannelMember, `${prefix}_pn`),
    pr: alias(communityChannelMember, `${prefix}_pr`),
    pp: alias(communityChannelMember, `${prefix}_pp`),
    cur: alias(accountChannelCursor, `${prefix}_cur`),
    notify: alias(communityChannelMember, `${prefix}_notify`),
    rootMsg: alias(communityMessage, `${prefix}_root`),
    th: aliasedTable(communityChannel, `${prefix}_th`),
  };
}

type AuthAliases = ReturnType<typeof makeAuthAliases>;

const selfCols = (a: AuthAliases) => ({
  selfUserId: col<string | null>(a.u.id, "k_self_uid"),
  selfIsBot: col<boolean | number | null>(a.u.isBot, "k_self_is_bot"),
  selfOwnerUserId: col<string | null>(a.u.ownerUserId, "k_self_owner_uid"),
  selfDeletedAt: col<string | null>(a.u.deletedAt, "k_self_deleted_at"),
  selfBotActive: col<boolean | number | null>(a.bot.isActive, "k_self_bot_active"),
  selfAccessId: col<string | null>(a.acc.id, "k_self_access_id"),
});

const srvPermCols = (a: AuthAliases) => ({
  serverDefaultNotificationLevel: col<string | null>(a.srv.defaultNotificationLevel, "k_srv_dn"),
  anchorCategoryPrivate: col<number | null>(a.cat.private, "k_cat_priv"),
  serverMemberId: col<string | null>(a.sm.id, "k_sm_id"),
  serverMemberRole: col<string | null>(a.sm.role, "k_sm_role"),
  botOwnerHideMyBots: col<boolean | number | null>(a.bom.hideMyBots, "k_bo_hide"),
  botOwnerAllowInPrivate: col<boolean | number | null>(a.bom.allowBotInPrivateWithoutOwner, "k_bo_ap"),
  botOwnerAccessId: col<string | null>(a.boa.id, "k_bo_acc_id"),
  permNoneId: col<string | null>(a.pn.id, "k_pnone_id"),
  permReadId: col<string | null>(a.pr.id, "k_pread_id"),
  permPosterId: col<string | null>(a.pp.id, "k_pposter_id"),
  srvName: col<string | null>(a.srv.name, "k_srv_name"),
  srvDisc: col<string | null>(a.srv.discriminator, "k_srv_disc"),
});

function dmFriendshipCols(
  accountId: string,
  peerIdCol: SQLWrapper,
  includeComm: boolean,
  dmGuardExpr?: SQL<unknown>,
) {
  const sub = (status: string, fwd: boolean) => {
    const q = fwd
      ? sql`(
          SELECT f.id FROM community_friendship f
          WHERE +f.requester_id = ${accountId} AND f.status = ${status} AND f.addressee_id = ${peerIdCol}
          LIMIT 1
        )`
      : sql`(
          SELECT f.id FROM community_friendship f
          WHERE f.requester_id = ${peerIdCol} AND f.status = ${status} AND +f.addressee_id = ${accountId}
          LIMIT 1
        )`;
    return dmGuardExpr
      ? sql<string | null>`CASE WHEN ${dmGuardExpr} THEN ${q} ELSE NULL END`
      : sql<string | null>`${q}`;
  };
  return {
    blockFwdId: sub("blocked", true).as("k_bfwd_id"),
    blockRevId: sub("blocked", false).as("k_brev_id"),
    friendFwdId: (includeComm ? sub("accepted", true) : NULL_STR).as("k_ffwd_id"),
    friendRevId: (includeComm ? sub("accepted", false) : NULL_STR).as("k_frev_id"),
  };
}

type JoinChain = { leftJoin: (table: unknown, on: unknown) => JoinChain };
type JoinQuery = { leftJoin: (table: never, on: never) => unknown };

function joinSelfAccount<T extends JoinQuery>(
  q: T,
  a: AuthAliases,
  accountId: string,
  accChannelCol: SQLWrapper,
): T {
  return (q as unknown as JoinChain)
    .leftJoin(a.u, eq(a.u.id, accountId))
    .leftJoin(a.bot, eq(a.bot.userId, accountId))
    .leftJoin(
      a.acc,
      and(eq(a.acc.channelId, accChannelCol), eq(a.acc.userId, accountId), eq(a.acc.relation, "access")),
    ) as unknown as T;
}

function applyServerPermJoins<T extends JoinQuery>(
  q: T,
  a: AuthAliases,
  accountId: string,
  serverIdCol: SQLWrapper,
  anchorIdCol: SQLWrapper,
): T {
  const rel = (
    m: { channelId: SQLWrapper; userId: SQLWrapper; relation: SQLWrapper },
    r: string,
    uid: string | SQLWrapper,
  ) => and(eq(m.channelId, anchorIdCol), eq(m.userId, uid), eq(m.relation, r));
  return (joinSelfAccount(q, a, accountId, anchorIdCol) as unknown as JoinChain)
    .leftJoin(a.bom, and(eq(a.bom.serverId, serverIdCol), eq(a.bom.userId, a.u.ownerUserId)))
    .leftJoin(a.boa, rel(a.boa, "access", a.u.ownerUserId))
    .leftJoin(a.pn, rel(a.pn, "perm_none", accountId))
    .leftJoin(a.pr, rel(a.pr, "perm_read", accountId))
    .leftJoin(a.pp, rel(a.pp, "poster", accountId)) as unknown as T;
}

function joinThreadAndCursor<T extends JoinQuery>(
  q: T,
  a: AuthAliases,
  accountId: string,
  seqNum: number,
): T {
  return (q as unknown as JoinChain)
    .leftJoin(a.rootMsg, and(eq(a.rootMsg.channelId, communityChannel.id), eq(a.rootMsg.seq, seqNum)))
    .leftJoin(a.th, and(eq(a.th.parentChannelId, communityChannel.id), eq(a.th.parentMessageId, a.rootMsg.id)))
    .leftJoin(a.cur, and(eq(a.cur.accountId, accountId), eq(a.cur.channelId, a.th.id)))
    .leftJoin(
      a.notify,
      and(eq(a.notify.channelId, a.th.id), eq(a.notify.userId, accountId), eq(a.notify.relation, "notify")),
    ) as unknown as T;
}

function finalizeThreadRef(
  row: (RawAuthChannelRow & { rootMessageId: string | null; th?: RawChRow | null }) | undefined,
  accountId: string,
  seqNum: number,
  threadRef: ChannelRef | undefined,
  includeComm = false,
): KernelResolveResult {
  const anchorAuth = evaluateResolvedAuthRow(row, accountId, { includeCommunicationChecks: false });
  if (!anchorAuth.ok) return anchorAuth;
  if (!row?.ch?.id || !row.rootMessageId || seqNum <= 0) {
    return { ok: false, status: 404, code: "not_found", error: "root message not found" };
  }
  if (!row.th?.id) {
    return {
      ok: false,
      status: 404,
      code: "thread_not_found",
      error: "thread not found",
      parentChannelId: row.ch.id!,
      rootMessageId: row.rootMessageId,
      ...(threadRef ? { canonicalRef: threadRef } : {}),
    };
  }
  return evaluateResolvedAuthRow(
    {
      ...row,
      ch: {
        ...row.th,
        serverId: row.ch.serverId,
        categoryId: null,
        parentChannelId: row.ch.id,
        parentMessageId: row.rootMessageId,
        type: row.th.type ?? "thread",
        postingPolicy: row.ch.postingPolicy,
        botDefaultPermission: row.ch.botDefaultPermission,
      },
      parent: row.ch,
    },
    accountId,
    {
      includeCommunicationChecks: includeComm,
      canonicalRef: threadRef,
      parentChannel: anchorAuth.resolved.channel,
    },
  );
}

export function buildChannelIdAuthQuery(
  db: Database,
  accountId: string,
  includeComm: boolean,
  whereExpr: SQL<unknown>,
) {
  const a = makeAuthAliases("k_id");
  const dmPeer = alias(communityChannelMember, "k_id_dm_peer");
  const peerU = alias(user, "k_id_peer_u");
  const anchorId = sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`;
  const anchorCatId = sql<string | null>`
    CASE WHEN ${communityChannel.parentChannelId} IS NOT NULL THEN ${a.parentCh.categoryId} ELSE ${communityChannel.categoryId} END
  `;
  const isDmOrDmThread = sql`(${communityChannel.type} = 'dm' OR ${a.parentCh.type} = 'dm')`;
  return applyServerPermJoins(
    db
      .select({
        ch: projectChCols(communityChannel, "k_ch"),
        parent: projectChCols(a.parentCh, "k_pa"),
        ...selfCols(a),
        ...srvPermCols(a),
        dmPeerUserId: col<string | null>(peerU.id, "k_dm_peer_uid"),
        dmPeerIsBot: col<boolean | number | null>(peerU.isBot, "k_dm_peer_is_bot"),
        dmPeerOwnerUserId: col<string | null>(peerU.ownerUserId, "k_dm_peer_owner_uid"),
        dmPeerName: col<string | null>(peerU.name, "k_dm_peer_name"),
        dmPeerDisc: col<string | null>(peerU.discriminator, "k_dm_peer_disc"),
        viewerReadSeq: viewerWatermarkCol(a.cur),
        ...dmFriendshipCols(accountId, dmPeer.userId, includeComm, isDmOrDmThread),
      })
      .from(communityChannel)
      .leftJoin(a.parentCh, eq(a.parentCh.id, communityChannel.parentChannelId))
      .leftJoin(a.cat, eq(a.cat.id, anchorCatId))
      .leftJoin(a.srv, eq(a.srv.id, communityChannel.serverId))
      .leftJoin(a.sm, and(eq(a.sm.serverId, communityChannel.serverId), eq(a.sm.userId, accountId)))
      .leftJoin(a.cur, and(eq(a.cur.accountId, accountId), eq(a.cur.channelId, communityChannel.id))),
    a,
    accountId,
    communityChannel.serverId,
    anchorId,
  )
    .leftJoin(
      dmPeer,
      and(
        isDmOrDmThread,
        eq(dmPeer.channelId, anchorId),
        eq(dmPeer.relation, "access"),
        ne(dmPeer.userId, accountId),
      ),
    )
    .leftJoin(peerU, and(isDmOrDmThread, eq(peerU.id, dmPeer.userId), isNull(peerU.deletedAt)))
    .where(whereExpr)
    .limit(1);
}

async function queryChannelIdAuthRow(
  db: Database,
  accountId: string,
  includeComm: boolean,
  whereExpr: SQL<unknown>,
): Promise<RawAuthChannelRow | undefined> {
  const [row] = await buildChannelIdAuthQuery(db, accountId, includeComm, whereExpr);
  return row;
}

/** Single-query channel ID or canonical Alook ref resolution + fail-closed ACL + channel head. */
export async function resolveAndAuthorize(
  db: Database,
  input: KernelResolveInput,
): Promise<KernelResolveResult> {
  const includeComm = input.includeCommunicationChecks === true;
  if (input.kind === "channel_id") {
    const row = await queryChannelIdAuthRow(db, input.accountId, includeComm, eq(communityChannel.id, input.channelId));
    const canonicalRef =
      row?.ch && !row.ch.parentChannelId && row.ch.serverId && row.srvName && row.srvDisc && row.ch.name
        ? (formatCanonicalRef({ type: "text", serverHandle: formatHandle(row.srvName, row.srvDisc), name: row.ch.name }) ?? undefined)
        : undefined;
    return evaluateResolvedAuthRow(row, input.accountId, {
      includeCommunicationChecks: includeComm,
      ...(canonicalRef ? { canonicalRef } : {}),
    });
  }

  let parsed: ReturnType<typeof parseRef>;
  try {
    parsed = parseRef(input.ref as ChannelRef);
  } catch {
    return { ok: false, status: 400, code: "invalid_ref", error: "invalid ref" };
  }

  if (parsed.server === WORK_SERVER || (parsed.server === GROUP_SERVER && parsed.threadRootSeq === undefined)) {
    const type = parsed.server === WORK_SERVER ? "work_thread" : "group_dm";
    const row = await queryChannelIdAuthRow(
      db,
      input.accountId,
      includeComm,
      and(eq(communityChannel.id, parsed.channel), eq(communityChannel.type, type))!,
    );
    const canonicalRef =
      formatCanonicalRef(
        type === "work_thread"
          ? { type: "work_thread", workThreadId: parsed.channel }
          : { type: "group_dm", groupId: parsed.channel },
      ) ?? undefined;
    return evaluateResolvedAuthRow(row, input.accountId, { includeCommunicationChecks: includeComm, canonicalRef });
  }
  if (parsed.server === DM_SERVER) {
    return resolveDmRef(db, input.accountId, parsed.channel, includeComm, parsed.threadRootSeq);
  }
  if (parsed.server === GROUP_SERVER) {
    return resolveGroupThreadRef(db, input.accountId, parsed.channel, parsed.threadRootSeq ?? 0);
  }
  const srvHandle = parseNameAndTag(parsed.server);
  if (!srvHandle) return { ok: false, status: 400, code: "invalid_ref", error: "invalid server handle" };
  return resolveServerRef(db, input.accountId, srvHandle, parsed.channel, parsed.threadRootSeq);
}

async function resolveDmRef(
  db: Database,
  accountId: string,
  peerSegment: string,
  includeComm: boolean,
  threadRootSeq?: number,
): Promise<KernelResolveResult> {
  const peerHandle = parseNameAndTag(peerSegment);
  if (!peerHandle) return { ok: false, status: 400, code: "invalid_ref", error: "invalid dm peer handle" };
  const a = makeAuthAliases("k_dm");
  const peerU = alias(user, "k_dm_peer_u");
  const peerCm = alias(communityChannelMember, "k_dm_peer_cm");
  const lookupSeq = threadRootSeq !== undefined && threadRootSeq > 0 ? threadRootSeq : null;
  const base = db
    .select({
      ch: projectChCols(communityChannel, "k_ch"),
      ...selfCols(a),
      dmPeerUserId: col<string | null>(peerU.id, "k_dm_peer_uid"),
      dmPeerIsBot: col<boolean | number | null>(peerU.isBot, "k_dm_peer_is_bot"),
      dmPeerOwnerUserId: col<string | null>(peerU.ownerUserId, "k_dm_peer_owner_uid"),
      peerName: col<string>(peerU.name, "k_dm_peer_name"),
      peerDisc: col<string>(peerU.discriminator, "k_dm_peer_disc"),
      viewerReadSeq: viewerWatermarkCol(a.cur),
      viewerNotifyId: (lookupSeq !== null ? col<string | null>(a.notify.id, "k_viewer_notify_id") : NULL_STR.as("k_viewer_notify_id")),
      rootMessageId: (lookupSeq !== null ? col<string | null>(a.rootMsg.id, "k_root_id") : NULL_STR.as("k_root_id")),
      ...(lookupSeq !== null ? { th: projectChCols(a.th, "k_th") } : {}),
      ...dmFriendshipCols(accountId, peerU.id, includeComm),
    })
    .from(peerU)
    .innerJoin(peerCm, and(eq(peerCm.userId, peerU.id), eq(peerCm.relation, "access")))
    .innerJoin(communityChannel, and(eq(communityChannel.id, peerCm.channelId), eq(communityChannel.type, "dm")))
    .innerJoin(a.acc, and(eq(a.acc.channelId, communityChannel.id), eq(a.acc.userId, accountId), eq(a.acc.relation, "access")))
    .leftJoin(a.u, eq(a.u.id, accountId))
    .leftJoin(a.bot, eq(a.bot.userId, accountId));
  const [dmRow] = await (lookupSeq !== null
    ? joinThreadAndCursor(base, a, accountId, lookupSeq)
    : base.leftJoin(a.cur, and(eq(a.cur.accountId, accountId), eq(a.cur.channelId, communityChannel.id)))
  )
    .where(
      and(
        sql`${peerU.name} COLLATE NOCASE = ${peerHandle.name}`,
        eq(peerU.discriminator, peerHandle.discriminator),
        isNull(peerU.deletedAt),
        ne(peerU.id, accountId),
      ),
    )
    .limit(1);
  if (!dmRow) return { ok: false, status: 404, code: "not_found", error: "dm not found" };
  const resolvedPeerSegment = formatHandle(dmRow.peerName, dmRow.peerDisc);
  if (threadRootSeq === undefined) {
    return evaluateResolvedAuthRow(dmRow, accountId, {
      includeCommunicationChecks: includeComm,
      canonicalRef: formatCanonicalRef({ type: "dm", peerSegment: resolvedPeerSegment }) ?? undefined,
    });
  }
  return finalizeThreadRef(
    dmRow,
    accountId,
    lookupSeq ?? 0,
    formatCanonicalRef({ type: "thread", peerSegment: resolvedPeerSegment, rootSeq: lookupSeq ?? 0 }) ?? undefined,
    includeComm,
  );
}

async function resolveGroupThreadRef(
  db: Database,
  accountId: string,
  groupId: string,
  seqNum: number,
): Promise<KernelResolveResult> {
  const a = makeAuthAliases("k_grp");
  const [row] = await joinThreadAndCursor(
    joinSelfAccount(
      db
        .select({
          ch: projectChCols(communityChannel, "k_ch"),
          ...selfCols(a),
          rootMessageId: col<string | null>(a.rootMsg.id, "k_root_id"),
          th: projectChCols(a.th, "k_th"),
          viewerReadSeq: viewerWatermarkCol(a.cur),
          viewerNotifyId: col<string | null>(a.notify.id, "k_viewer_notify_id"),
        })
        .from(communityChannel),
      a,
      accountId,
      communityChannel.id,
    ),
    a,
    accountId,
    seqNum,
  )
    .where(and(eq(communityChannel.id, groupId), eq(communityChannel.type, "group_dm")))
    .limit(1);
  return finalizeThreadRef(row, accountId, seqNum, formatCanonicalRef({ type: "thread", groupId, rootSeq: seqNum }) ?? undefined);
}

async function resolveServerRef(
  db: Database,
  accountId: string,
  srvHandle: { name: string; discriminator: string },
  channelName: string,
  threadRootSeq: number | undefined,
): Promise<KernelResolveResult> {
  const a = makeAuthAliases("k_rs");
  const lookupSeq = threadRootSeq !== undefined && threadRootSeq > 0 ? threadRootSeq : null;
  const base = applyServerPermJoins(
    db
      .select({
        ch: projectChCols(communityChannel, "k_ch"),
        ...selfCols(a),
        ...srvPermCols(a),
        viewerReadSeq: viewerWatermarkCol(a.cur),
        viewerNotifyId: (lookupSeq !== null ? col<string | null>(a.notify.id, "k_viewer_notify_id") : NULL_STR.as("k_viewer_notify_id")),
        rootMessageId: (lookupSeq !== null ? col<string | null>(a.rootMsg.id, "k_root_id") : NULL_STR.as("k_root_id")),
        ...(lookupSeq !== null ? { th: projectChCols(a.th, "k_th") } : {}),
      })
      .from(a.srv)
      .innerJoin(a.sm, and(eq(a.sm.serverId, a.srv.id), eq(a.sm.userId, accountId)))
      .leftJoin(
        communityChannel,
        and(
          eq(communityChannel.serverId, a.srv.id),
          sql`${communityChannel.name} COLLATE NOCASE = ${channelName}`,
          isNull(communityChannel.parentChannelId),
        ),
      )
      .leftJoin(a.cat, eq(a.cat.id, communityChannel.categoryId)),
    a,
    accountId,
    a.srv.id,
    communityChannel.id,
  );
  const srvWhere = and(
    sql`${a.srv.name} COLLATE NOCASE = ${srvHandle.name}`,
    eq(a.srv.discriminator, srvHandle.discriminator),
  );
  const [row] = await (lookupSeq !== null
    ? joinThreadAndCursor(base, a, accountId, lookupSeq)
    : base.leftJoin(a.cur, and(eq(a.cur.accountId, accountId), eq(a.cur.channelId, communityChannel.id)))
  )
    .where(srvWhere)
    .limit(1);

  if (!row) return { ok: false, status: 404, code: "not_found", error: "server not found" };
  if (!row.ch?.id) return { ok: false, status: 404, code: "not_found", error: "channel not found" };
  const serverHandle = formatHandle(row.srvName!, row.srvDisc!);
  if (threadRootSeq === undefined) {
    return evaluateResolvedAuthRow(row, accountId, {
      includeCommunicationChecks: false,
      canonicalRef:
        formatCanonicalRef({ type: "text", serverHandle, name: row.ch.name ?? channelName }) ?? undefined,
    });
  }
  return finalizeThreadRef(
    row,
    accountId,
    lookupSeq ?? 0,
    formatCanonicalRef({ type: "thread", serverHandle, parentName: row.ch.name ?? channelName, rootSeq: lookupSeq ?? 0 }) ?? undefined,
  );
}

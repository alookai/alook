import { formatCanonicalRef, formatHandle, FORUM_ARCHIVE_TAG, isServerOwner, type ChannelListItem, type CommunityCliChannelGroup, type StoredChannelType } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { resolveMessageTarget } from "./resolve-ref"

const SERVERS_CHANNELS_RETRY_OPTS = { route: "community/servers-channels" }
const DEFAULT_LIMIT = 30
const MAX_LIMIT = 100
const DM_CATEGORY = { name: "Direct Messages", private: true } as const
const retry = <T>(fn: () => Promise<T>): Promise<T> => withD1Retry(fn, SERVERS_CHANNELS_RETRY_OPTS)

type EnrichableItem = { id: string; serverId?: string | null; item: ChannelListItem }
type DmRow = Awaited<ReturnType<typeof queries.communityDm.listDMs>>[number]
type GroupDmRow = Awaited<ReturnType<typeof queries.communityGroupDm.listGroupDMs>>[number]
type WorkThreadRow = Awaited<ReturnType<typeof queries.communityWorkThread.listAccessibleWorkThreadsForUser>>[number]
type ThreadLike = { id: string; name: string | null; serverId: string | null; parentChannelId: string | null; parentMessageId: string | null }

export function serverIconUrl(server: { id: string; icon: string | null }): string | null {
  if (!server.icon) return null
  return `/api/community/servers/${server.id}/icon?v=${encodeURIComponent(server.icon)}`
}

export function parseCliChannelListLimit(raw: string | undefined): { ok: true; value: number } | { ok: false } {
  if (raw === undefined) return { ok: true, value: DEFAULT_LIMIT }
  if (!/^[1-9]\d*$/.test(raw)) return { ok: false }
  const n = Number(raw)
  return Number.isSafeInteger(n) && n >= 1 && n <= MAX_LIMIT ? { ok: true, value: n } : { ok: false }
}

async function applyChannelListEnrichment(db: Database, userId: string, entries: readonly EnrichableItem[]): Promise<void> {
  if (entries.length === 0 || typeof queries.communityChannelList?.enrichChannelListMetadata !== "function") return
  for (let i = 0; i < entries.length; i += MAX_LIMIT) {
    const batch = entries.slice(i, i + MAX_LIMIT)
    const metaById = await retry(() =>
      queries.communityChannelList.enrichChannelListMetadata(
        db, userId, batch.map((e) => ({ id: e.id, ref: e.item.ref, type: e.item.type, serverId: e.serverId ?? null })),
      ),
    )
    for (const entry of batch) {
      const meta = metaById.get(entry.id)
      entry.item.unread = meta?.unread ?? 0
      if (meta?.last) entry.item.last = meta.last
      if (meta?.unrepliedMention && meta.unrepliedMentionRef) {
        entry.item.unrepliedMention = true
        entry.item.unrepliedMentionRef = meta.unrepliedMentionRef
      }
    }
  }
}

function compareByLastAtDesc(
  a: { lastAt?: string | null; fallbackAt?: string | null; ref: string },
  b: { lastAt?: string | null; fallbackAt?: string | null; ref: string },
): number {
  const aHas = Boolean(a.lastAt)
  const bHas = Boolean(b.lastAt)
  if (aHas !== bHas) return aHas ? -1 : 1
  const aKey = a.lastAt ?? a.fallbackAt ?? ""
  const bKey = b.lastAt ?? b.fallbackAt ?? ""
  return aKey !== bKey ? bKey.localeCompare(aKey) : a.ref.localeCompare(b.ref)
}

function toDmItem(row: DmRow): ChannelListItem<"dm"> {
  const peerHandle = formatHandle(row.otherUserName, row.otherUserDiscriminator)
  return { ref: formatCanonicalRef({ type: "dm", peerSegment: peerHandle })!, name: peerHandle, type: "dm", visibility: "private" }
}

function toGroupDmItem(group: GroupDmRow, includeResourceIds = false): ChannelListItem<"group_dm"> {
  const fallbackName = group.memberPreviews.map((m) => m.name).filter(Boolean).join(", ") || group.id
  return {
    ...(includeResourceIds ? { id: group.id } : {}),
    ref: formatCanonicalRef({ type: "group_dm", groupId: group.id })!,
    name: group.channel.name?.trim() || fallbackName,
    type: "group_dm",
    visibility: "private",
    memberCount: group.memberCount,
  }
}

function toWorkThreadItem(wt: WorkThreadRow, includeResourceIds = false): ChannelListItem<"work_thread"> {
  return {
    ...(includeResourceIds ? { id: wt.channelId } : {}),
    ref: formatCanonicalRef({ type: "work_thread", workThreadId: wt.channelId })!,
    name: wt.title.trim() || wt.channelId,
    type: "work_thread",
    visibility: "private",
  }
}

async function filterUnarchivedForumThreads<T extends ThreadLike>(
  db: Database,
  threads: readonly T[],
  isForumThread: (t: T) => boolean,
): Promise<T[]> {
  const openerIds = threads.filter((t) => isForumThread(t) && Boolean(t.parentMessageId)).map((t) => t.parentMessageId!)
  if (openerIds.length === 0) return [...threads]
  const archived = new Set(await retry(() => queries.communityMessageTag.filterMessageIdsByTag(db, openerIds, FORUM_ARCHIVE_TAG)))
  return threads.filter((t) => !t.parentMessageId || !archived.has(t.parentMessageId))
}

function buildChannelGroupsFromRows(
  server: { id: string; name: string; discriminator: string },
  rows: ReadonlyArray<{ id: string; name: string; type: CommunityCliChannelGroup["channels"][number]["type"]; categoryId: string | null }>,
  categories: ReadonlyArray<{ id: string; name: string; position: number | null; private: number | null }>,
  includeResourceIds = false,
  outEntries?: EnrichableItem[],
): CommunityCliChannelGroup[] {
  const categoryById = new Map<
    string,
    { id: string; name: string; position: number | null; private: number | null }
  >()
  for (const cat of categories) categoryById.set(cat.id, cat)

  const uncategorized: CommunityCliChannelGroup["channels"] = []
  const byCategory = new Map<string, CommunityCliChannelGroup["channels"]>()

  for (const row of rows) {
    const cat = row.categoryId ? categoryById.get(row.categoryId) : null
    const isPrivate = Boolean(cat && (cat.private ?? 0) === 1)
    const ref = formatCanonicalRef({
      type: (row.type ?? "text") as StoredChannelType,
      serverHandle: formatHandle(server.name, server.discriminator),
      name: row.name,
    })
    const item: CommunityCliChannelGroup["channels"][number] = {
      ...(includeResourceIds ? { id: row.id } : {}),
      ref: ref!,
      name: row.name,
      type: row.type,
      visibility: isPrivate ? "private" : "public",
    }
    outEntries?.push({ id: row.id, serverId: server.id, item })
    if (!row.categoryId || !cat) {
      uncategorized.push(item)
    } else {
      const bucket = byCategory.get(row.categoryId) ?? []
      bucket.push(item)
      byCategory.set(row.categoryId, bucket)
    }
  }

  const serverGroups: CommunityCliChannelGroup[] = []
  if (uncategorized.length > 0) {
    serverGroups.push({ category: null, channels: uncategorized })
  }
  for (const cat of categories) {
    const items = byCategory.get(cat.id)
    if (!items || items.length === 0) continue
    serverGroups.push({
      category: { name: cat.name, private: (cat.private ?? 0) === 1 },
      channels: items,
    })
  }
  return serverGroups
}

export async function buildServerChannelGroups(
  db: Database,
  server: { id: string; name: string; discriminator: string },
  memberUserId: string,
  opts?: { includeResourceIds?: boolean; enrich?: boolean },
): Promise<CommunityCliChannelGroup[]> {
  const [rows, categories] = await Promise.all([
    withD1Retry(
      () => queries.communityChannel.listServerChannelsForViewer(db, server.id, memberUserId),
      SERVERS_CHANNELS_RETRY_OPTS,
    ),
    withD1Retry(
      () => queries.communityCategory.listCategoriesByServer(db, server.id),
      SERVERS_CHANNELS_RETRY_OPTS,
    ),
  ])

  const entries: EnrichableItem[] = []
  const groups = buildChannelGroupsFromRows(server, rows, categories, opts?.includeResourceIds ?? false, entries)
  if (opts?.enrich) await applyChannelListEnrichment(db, memberUserId, entries)
  return groups
}

export async function buildDmChannelGroups(db: Database, memberUserId: string): Promise<CommunityCliChannelGroup<"dm">[]> {
  const [dmRows, readableDmIds] = await Promise.all([
    retry(() => queries.communityDm.listDMs(db, memberUserId)),
    retry(() => queries.communityInbox.listReadableDmChannelIds(db, memberUserId)),
  ])
  const readableSet = new Set(readableDmIds)
  const entries = dmRows
    .filter((row) => readableSet.has(row.id))
    .map((row) => ({ id: row.id, fallbackAt: row.lastMessageAt ?? row.createdAt, item: toDmItem(row) }))
  if (entries.length === 0) return []
  await applyChannelListEnrichment(db, memberUserId, entries)
  entries.sort((a, b) => compareByLastAtDesc(
    { lastAt: a.item.last?.at, fallbackAt: a.fallbackAt, ref: a.item.ref },
    { lastAt: b.item.last?.at, fallbackAt: b.fallbackAt, ref: b.item.ref },
  ))
  return [{ category: { ...DM_CATEGORY }, channels: entries.map((e) => e.item) }]
}

export async function buildGroupDmChannelGroups(
  db: Database,
  memberUserId: string,
  opts?: { includeResourceIds?: boolean; enrich?: boolean },
): Promise<CommunityCliChannelGroup[]> {
  const groupDms = await retry(() => queries.communityGroupDm.listGroupDMs(db, memberUserId))
  if (groupDms.length === 0) return []
  const entries = groupDms.map((g) => ({ id: g.id, item: toGroupDmItem(g, opts?.includeResourceIds) }))
  if (opts?.enrich) await applyChannelListEnrichment(db, memberUserId, entries)
  return [{ category: null, channels: entries.map((e) => e.item) }]
}

export async function buildWorkThreadChannelGroups(
  db: Database,
  memberUserId: string,
  opts?: { includeResourceIds?: boolean; enrich?: boolean },
): Promise<CommunityCliChannelGroup[]> {
  const threads = await retry(() => queries.communityWorkThread.listAccessibleWorkThreadsForUser(db, memberUserId))
  if (threads.length === 0) return []
  const entries = threads.map((t) => ({ id: t.channelId, item: toWorkThreadItem(t, opts?.includeResourceIds) }))
  if (opts?.enrich) await applyChannelListEnrichment(db, memberUserId, entries)
  return [{ category: null, channels: entries.map((e) => e.item) }]
}

export async function listChildThreadsForCli(
  db: Database,
  userId: string,
  parentRef: string,
  callerKind: "human" | "bot",
  limit = DEFAULT_LIMIT,
): Promise<{ ok: true; channels: ChannelListItem[] } | { ok: false; status: number; error: string }> {
  const resolved = await resolveMessageTarget(db, userId, { ref: parentRef }, callerKind, "read")
  if (!resolved.ok) return { ok: false, status: resolved.status, error: resolved.error }
  const parent = resolved.value.access.channel
  if (!parent || parent.parentChannelId || (parent.type !== "text" && parent.type !== "forum" && parent.type !== "group_dm")) {
    return { ok: false, status: 400, error: "channel does not support child threads" }
  }

  const isForum = parent.type === "forum"
  const pageSize = isForum ? Math.min(Math.max(limit * 2, 50), 100) : limit
  const [firstPage, parentCategory] = await Promise.all([
    retry(() => queries.communityChannel.listChildChannels(db, parent.id, { archived: false, type: "thread", limit: pageSize })),
    parent.categoryId ? retry(() => queries.communityCategory.getCategory(db, parent.categoryId!)) : Promise.resolve(null),
  ])
  const visible = await filterUnarchivedForumThreads(db, firstPage, () => isForum)
  if (isForum && visible.length < limit && firstPage.length === pageSize) {
    let page = firstPage
    for (let round = 1; round < 5 && visible.length < limit && page.length === pageSize; round += 1) {
      const tail = page[page.length - 1]!
      page = await retry(() => queries.communityChannel.listChildChannels(db, parent.id, {
        archived: false,
        type: "thread",
        limit: pageSize,
        cursor: { activityAt: tail.lastMessageAt ?? tail.createdAt, id: tail.id },
      }))
      if (page.length === 0) break
      visible.push(...(await filterUnarchivedForumThreads(db, page, () => true)))
    }
  }
  const bounded = visible.slice(0, limit)
  if (bounded.length === 0) return { ok: true, channels: [] }

  const openerIds = bounded.map((c) => c.parentMessageId).filter((id): id is string => Boolean(id))
  const [openerSeqByMsgId, serverRow] = await Promise.all([
    retry(() => queries.communityChannelList.listMessageSeqsByIds(db, openerIds)),
    parent.serverId ? retry(() => queries.communityServer.getServer(db, parent.serverId!)) : Promise.resolve(null),
  ])
  const visibility: "public" | "private" = parent.type === "group_dm" || Boolean(parentCategory && (parentCategory.private ?? 0) === 1) ? "private" : "public"
  const serverHandle = serverRow ? formatHandle(serverRow.name, serverRow.discriminator) : undefined

  const entries: EnrichableItem[] = []
  for (const child of bounded) {
    const rootSeq = child.parentMessageId ? openerSeqByMsgId.get(child.parentMessageId) : undefined
    if (rootSeq === undefined) continue
    const ref = parent.type === "group_dm"
      ? formatCanonicalRef({ type: "thread", groupId: parent.id, rootSeq })
      : serverHandle && parent.name
        ? formatCanonicalRef({ type: "thread", serverHandle, parentName: parent.name, rootSeq })
        : null
    if (ref) entries.push({ id: child.id, serverId: child.serverId, item: { ref, name: child.name?.trim() || `#${rootSeq}`, type: "thread", visibility } })
  }
  await applyChannelListEnrichment(db, userId, entries)
  return { ok: true, channels: entries.map((e) => e.item) }
}

type GlobalCandidate = EnrichableItem & { activityAt: string; hasUnreadMention: boolean }

export async function listGlobalRecentChannelsForCli(
  db: Database,
  userId: string,
  limit = DEFAULT_LIMIT,
): Promise<{ channels: ChannelListItem[] }> {
  const [dmRows, readableDmIds, groupDms, workThreads, servers, participatingThreads] = await Promise.all([
    retry(() => queries.communityDm.listDMs(db, userId)),
    retry(() => queries.communityInbox.listReadableDmChannelIds(db, userId)),
    retry(() => queries.communityGroupDm.listGroupDMs(db, userId)),
    retry(() => queries.communityWorkThread.listAccessibleWorkThreadsForUser(db, userId)),
    retry(() => queries.communityServer.listUserServers(db, userId)),
    retry(() => queries.communityChannelList.listParticipatingActiveThreadsForUser(db, userId)),
  ])

  const serverById = new Map(servers.map((s) => [s.id, s]))
  const serverIds = servers.map((s) => s.id)
  const [channelsByServer, categoriesByServer] = serverIds.length > 0
    ? await Promise.all([
        retry(() => queries.communityChannel.listServerChannelsForViewerBatch(db, serverIds, userId)),
        retry(() => queries.communityCategory.listCategoriesByServers(db, serverIds)),
      ])
    : [new Map(), new Map()]

  const visibleTopLevelById = new Map<string, { id: string; name: string; type: string; serverId: string; isPrivate: boolean; lastMessageAt: string | null; createdAt: string }>()
  for (const server of servers) {
    const privateCatIds = new Set((categoriesByServer.get(server.id) ?? []).filter((c: { private: number | null }) => (c.private ?? 0) === 1).map((c: { id: string }) => c.id))
    for (const ch of channelsByServer.get(server.id) ?? []) {
      if (!ch.archived) {
        visibleTopLevelById.set(ch.id, {
          id: ch.id, name: ch.name ?? ch.id, type: ch.type, serverId: server.id,
          isPrivate: Boolean(ch.categoryId && privateCatIds.has(ch.categoryId)),
          lastMessageAt: ch.lastMessageAt ?? null, createdAt: ch.createdAt,
        })
      }
    }
  }

  const readableDmSet = new Set(readableDmIds)
  const groupDmById = new Map(groupDms.map((g) => [g.id, g]))
  const workThreadIdSet = new Set(workThreads.map((wt) => wt.channelId))
  const visibleAnchorIds = [
    ...visibleTopLevelById.keys(),
    ...groupDmById.keys(),
    ...readableDmSet,
    ...workThreadIdSet,
  ]
  const unreadMentions = visibleAnchorIds.length > 0
    ? await retry(() => queries.communityMention.listUnreadMentions(db, userId, { limit, visibleAnchorChannelIds: visibleAnchorIds }))
    : []
  const unreadMentionIds = new Set(unreadMentions.map((r) => r.message.channelId))

  const participatingById = new Map(participatingThreads.map((t) => [t.id, t]))
  const missingMentionThreadIds = [...unreadMentionIds].filter(
    (id) => !participatingById.has(id) && !visibleTopLevelById.has(id) && !groupDmById.has(id) && !readableDmSet.has(id) && !workThreadIdSet.has(id),
  )
  const extraThreads = missingMentionThreadIds.length > 0
    ? await retry(() => queries.communityChannelList.listActiveThreadsByIds(db, missingMentionThreadIds))
    : []
  const dedupedThreads = [...new Map([...participatingThreads, ...extraThreads].filter((t) => visibleTopLevelById.has(t.parentChannelId) || groupDmById.has(t.parentChannelId)).map((t) => [t.id, t])).values()]
  const activeThreads = await filterUnarchivedForumThreads(db, dedupedThreads, (t) => visibleTopLevelById.get(t.parentChannelId)?.type === "forum")

  const preCap = Math.min(Math.max(limit + 15, limit), MAX_LIMIT)
  const sortedThreads = [...activeThreads]
    .sort((a, b) => Number(unreadMentionIds.has(b.id)) - Number(unreadMentionIds.has(a.id)) || (b.lastMessageAt ?? b.createdAt).localeCompare(a.lastMessageAt ?? a.createdAt))
    .slice(0, preCap)
  const threadOpenerIds = sortedThreads.map((t) => t.parentMessageId).filter((id): id is string => Boolean(id))
  const openerSeqByMsgId = threadOpenerIds.length > 0
    ? await retry(() => queries.communityChannelList.listMessageSeqsByIds(db, threadOpenerIds))
    : new Map<string, number>()

  const candidates: GlobalCandidate[] = []
  const push = (id: string, activityAt: string, item: ChannelListItem, serverId?: string | null) =>
    candidates.push({ id, serverId, activityAt, hasUnreadMention: unreadMentionIds.has(id), item })

  for (const dm of dmRows) if (readableDmSet.has(dm.id)) push(dm.id, dm.lastMessageAt ?? dm.createdAt, toDmItem(dm))
  for (const g of groupDms) push(g.id, g.lastMessageAt ?? g.createdAt, toGroupDmItem(g))
  for (const wt of workThreads) push(wt.channelId, wt.updatedAt, toWorkThreadItem(wt))
  for (const ch of visibleTopLevelById.values()) {
    const srv = serverById.get(ch.serverId)
    const ref = srv && formatCanonicalRef({ type: (ch.type ?? "text") as StoredChannelType, serverHandle: formatHandle(srv.name, srv.discriminator), name: ch.name })
    if (ref) push(ch.id, ch.lastMessageAt ?? ch.createdAt, { ref, name: ch.name, type: ch.type as ChannelListItem["type"], visibility: ch.isPrivate ? "private" : "public" }, ch.serverId)
  }
  for (const th of sortedThreads) {
    const rootSeq = th.parentMessageId ? openerSeqByMsgId.get(th.parentMessageId) : undefined
    if (rootSeq === undefined) continue
    const groupParent = groupDmById.get(th.parentChannelId)
    const serverParent = visibleTopLevelById.get(th.parentChannelId)
    const srv = serverParent ? serverById.get(serverParent.serverId) : undefined
    const ref = groupParent
      ? formatCanonicalRef({ type: "thread", groupId: groupParent.id, rootSeq })
      : serverParent && srv
        ? formatCanonicalRef({ type: "thread", serverHandle: formatHandle(srv.name, srv.discriminator), parentName: serverParent.name, rootSeq })
        : null
    if (ref) {
      push(th.id, th.lastMessageAt ?? th.createdAt, {
        ref, name: th.name?.trim() || `#${rootSeq}`, type: "thread", visibility: groupParent || serverParent?.isPrivate ? "private" : "public",
      }, th.serverId)
    }
  }

  candidates.sort((a, b) =>
    Number(b.hasUnreadMention) - Number(a.hasUnreadMention) || b.activityAt.localeCompare(a.activityAt) || a.item.ref.localeCompare(b.item.ref),
  )
  const bounded = candidates.slice(0, preCap)
  await applyChannelListEnrichment(db, userId, bounded)
  bounded.sort((a, b) => compareByLastAtDesc(
    { lastAt: a.item.last?.at, fallbackAt: a.activityAt, ref: a.item.ref },
    { lastAt: b.item.last?.at, fallbackAt: b.activityAt, ref: b.item.ref },
  ))
  return { channels: bounded.slice(0, limit).map((c) => c.item) }
}

export interface ApiBotChannelsSummary {
  groups: CommunityCliChannelGroup[]
  servers: Array<{
    id: string
    name: string
    handle: string
    icon: string | null
    canLeave: boolean
  }>
}

export async function listBotServerChannels(
  db: Database,
  botUserId: string,
): Promise<ApiBotChannelsSummary> {
  const [servers, groupDmGroups] = await Promise.all([
    withD1Retry(
      () => queries.communityServer.listUserServers(db, botUserId),
      SERVERS_CHANNELS_RETRY_OPTS,
    ),
    buildGroupDmChannelGroups(db, botUserId, { includeResourceIds: true }),
  ])

  let perServer: CommunityCliChannelGroup[][] = []
  if (servers.length > 0) {
    const serverIds = servers.map((server) => server.id)
    const [channelsByServer, categoriesByServer] = await Promise.all([
      withD1Retry(() => queries.communityChannel.listServerChannelsForViewerBatch(db, serverIds, botUserId), SERVERS_CHANNELS_RETRY_OPTS),
      withD1Retry(() => queries.communityCategory.listCategoriesByServers(db, serverIds), SERVERS_CHANNELS_RETRY_OPTS),
    ])
    perServer = servers.map((server) =>
      buildChannelGroupsFromRows(server, channelsByServer.get(server.id) ?? [], categoriesByServer.get(server.id) ?? [], true),
    )
  }

  return {
    groups: [...perServer.flat(), ...groupDmGroups],
    servers: servers.map((server) => ({
      id: server.id,
      name: server.name,
      handle: formatHandle(server.name, server.discriminator),
      icon: serverIconUrl(server),
      canLeave: !isServerOwner(server.role),
    })),
  }
}

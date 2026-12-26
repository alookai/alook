import type {
  AccountAttentionSnapshot,
  CommunityAcceptedFriendsRead,
  CommunityBlockedFriendsRead,
  CommunityBotsProfileRead,
  CommunityCategoryResource,
  CommunityChannelResource,
  CommunityDmConversationItem,
  CommunityDmsRead,
  CommunityMachineSummary,
  CommunityMemberRelation,
  CommunityMessageResource,
  CommunityPendingFriendsRead,
  CommunityPresenceRead,
  CommunityReadStateSnapshot,
  CommunityResourceProfile,
  CommunitySelfProfileRead,
  CommunityServerMembersRead,
  CommunityWsEvent,
  OwnedBotRuntimeEntry,
  ScheduleListResponse,
} from "@alook/shared"
import type { AlookMessagesPage } from "./domains/messages"
import type { AlookServerRecord } from "./domains/servers"
import type { AlookStreamMessage, AlookStreamPhase } from "./stream"

type Ev<K extends CommunityWsEvent["type"]> = Extract<CommunityWsEvent, { type: K }>
type ServerMember = CommunityServerMembersRead["members"][number]
type Dict<T> = Readonly<Record<string, T>>

export type AlookStateServer = AlookServerRecord & {
  readonly unread?: boolean
  readonly unreadSources?: ReadonlyArray<{ readonly channelId: string; readonly lastUnreadSeq: number }>
  readonly mentionSources?: ReadonlyArray<{
    readonly channelId: string
    readonly count: number
    readonly lastSeq: number
  }>
}

export type AlookStateMarkItem = {
  readonly id: string
  readonly server: string
  readonly serverId: string | null
  readonly channel: string
  readonly channelId: string
  readonly parentChannelId: string | null
  readonly messageId: string
}

export type AlookStateBot = CommunityBotsProfileRead["bots"][number] & {
  readonly isActive?: boolean
  readonly machineId?: string | null
  readonly runtimeConfigRevision?: number
}

export type AlookStateBotTask = {
  readonly botId: string
  readonly channelId: string
  readonly messageId: string
  readonly state: "running" | "blocked" | "done" | "sync"
  readonly updatedAt: string
}

export type AlookStateFriends = {
  readonly accepted: ReadonlyArray<CommunityAcceptedFriendsRead["friends"][number]>
  readonly pending: ReadonlyArray<CommunityPendingFriendsRead["pending"][number]>
  readonly blocked: ReadonlyArray<CommunityBlockedFriendsRead["blocked"][number]>
  readonly profiles: Dict<CommunityResourceProfile>
}

export type AlookStateChannelMessages = {
  readonly messages: ReadonlyArray<CommunityMessageResource>
  readonly profiles: Dict<CommunityResourceProfile>
  readonly hasMoreOlder: boolean
  readonly hasMoreNewer: boolean
  readonly olderCursor: string | null
  readonly newerCursor: string | null
  readonly latestSeq: number
}

export type AlookStateUnreadEntry = {
  readonly channelId: string
  readonly serverId: string | null
  readonly unread: boolean
  readonly lastUnreadSeq: number
  readonly attentionCount: number
  readonly mentionCount: number
}

export type AlookStatePresence = {
  readonly onlineUserIds: ReadonlyArray<string>
  readonly byServer: Dict<ReadonlyArray<string>>
}

export type AlookStateSnapshot = {
  readonly phase: AlookStreamPhase
  readonly hydrated: boolean
  readonly hydratedAt: number | null
  readonly me: CommunitySelfProfileRead | null
  readonly serverIds: ReadonlyArray<string>
  readonly servers: Dict<AlookStateServer>
  readonly channels: Dict<CommunityChannelResource>
  readonly channelsByServer: Dict<ReadonlyArray<string>>
  readonly categoriesByServer: Dict<ReadonlyArray<CommunityCategoryResource>>
  readonly dms: ReadonlyArray<CommunityDmConversationItem>
  readonly friends: AlookStateFriends
  readonly machines: Dict<CommunityMachineSummary>
  readonly bots: Dict<AlookStateBot>
  readonly botRuntimes: Dict<OwnedBotRuntimeEntry>
  readonly botTasks: Dict<AlookStateBotTask>
  readonly schedules: ScheduleListResponse | null
  readonly attention: AccountAttentionSnapshot | null
  readonly readState: CommunityReadStateSnapshot | null
  readonly unreadByChannel: Dict<AlookStateUnreadEntry>
  readonly marks: ReadonlyArray<AlookStateMarkItem>
  readonly presence: AlookStatePresence
  readonly messagesByChannel: Dict<AlookStateChannelMessages>
  readonly membersByServer: Dict<ReadonlyArray<ServerMember>>
  readonly membersByChannel: Dict<ReadonlyArray<CommunityMemberRelation>>
}

export type AlookStateRefreshHint = "attention" | "inbox" | "friends" | "servers" | "schedules"
export type AlookHydrateMarkWire = Omit<AlookStateMarkItem, "messageId"> & { m: { id: string } }
export type AlookHydrateFriendsBundle = {
  accepted: CommunityAcceptedFriendsRead
  pending: CommunityPendingFriendsRead
  blocked: CommunityBlockedFriendsRead
  presence?: CommunityPresenceRead
}
export type AlookHydratePayload = {
  me: CommunitySelfProfileRead
  servers: AlookStateServer[]
  channelsByServer: Record<string, CommunityChannelResource[]>
  categoriesByServer?: Record<string, CommunityCategoryResource[]>
  dms: CommunityDmsRead
  attention: (AccountAttentionSnapshot & { stale?: boolean }) | null
  marks?: AlookHydrateMarkWire[]
  friends?: AlookHydrateFriendsBundle
  machines?: CommunityMachineSummary[]
  bots?: AlookStateBot[]
  schedules?: ScheduleListResponse | null
  presenceByServer?: Record<string, CommunityPresenceRead>
}

type ReduceResult = { state: AlookStateSnapshot; changed: boolean; refresh?: AlookStateRefreshHint }

const same = (state: AlookStateSnapshot, refresh?: AlookStateRefreshHint): ReduceResult =>
  refresh ? { state, changed: false, refresh } : { state, changed: false }
const next = (state: AlookStateSnapshot, refresh?: AlookStateRefreshHint): ReduceResult =>
  refresh ? { state, changed: true, refresh } : { state, changed: true }

const indexById = <T extends { id: string }>(items: readonly T[]): Record<string, T> =>
  Object.fromEntries(items.map((item) => [item.id, item]))

const omitKey = <T>(map: Dict<T>, key: string): Record<string, T> => {
  const out = { ...map }
  delete out[key]
  return out
}

const patchKey = <T>(map: Dict<T>, key: string, patch: Partial<T>): Record<string, T> | null =>
  map[key] ? { ...map, [key]: { ...map[key]!, ...patch } } : null

const filterByKeys = <T>(map: Dict<T>, valid: Dict<unknown>): Record<string, T> =>
  Object.fromEntries(Object.entries(map).filter(([k]) => k in valid))

const sortByPos = <T extends { id: string; position: number }>(items: readonly T[]): T[] =>
  [...items].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))

const sortChannelIds = (ids: readonly string[], ch: Dict<CommunityChannelResource>): string[] =>
  [...new Set(ids)].sort((a, b) => (ch[a]?.position ?? 0) - (ch[b]?.position ?? 0) || a.localeCompare(b))

const toggleList = (list: readonly string[], id: string, add: boolean): string[] => {
  const set = new Set(list)
  if (add) set.add(id)
  else set.delete(id)
  return [...set]
}

export const createEmptyStateSnapshot = (): AlookStateSnapshot => ({
  phase: "disconnected", hydrated: false, hydratedAt: null, me: null, serverIds: [],
  servers: {}, channels: {}, channelsByServer: {}, categoriesByServer: {}, dms: [],
  friends: { accepted: [], pending: [], blocked: [], profiles: {} },
  machines: {}, bots: {}, botRuntimes: {}, botTasks: {}, schedules: null,
  attention: null, readState: null, unreadByChannel: {}, marks: [],
  presence: { onlineUserIds: [], byServer: {} },
  messagesByChannel: {}, membersByServer: {}, membersByChannel: {},
})

export const normalizeMarks = (rows: readonly AlookHydrateMarkWire[]): AlookStateMarkItem[] =>
  rows.map(({ m, ...rest }) => ({ ...rest, messageId: m.id }))

export function buildFriendsState(friends: AlookHydrateFriendsBundle): AlookStateFriends {
  const profiles: Record<string, CommunityResourceProfile> = {}
  for (const read of [friends.accepted, friends.pending, friends.blocked]) {
    if ("resources" in read) for (const p of read.resources.profiles) profiles[p.id] = p
  }
  return {
    accepted: friends.accepted.friends,
    pending: friends.pending.pending,
    blocked: friends.blocked.blocked,
    profiles,
  }
}

export function buildUnreadMap(
  servers: readonly AlookStateServer[],
  dms: readonly CommunityDmConversationItem[],
  attention: AccountAttentionSnapshot | null,
): Record<string, AlookStateUnreadEntry> {
  const unread: Record<string, AlookStateUnreadEntry> = {}
  const upsert = (
    channelId: string, serverId: string | null, seq: number, att: number, mentions: number, active: boolean,
  ) => {
    const prev = unread[channelId]
    unread[channelId] = {
      channelId, serverId: serverId ?? prev?.serverId ?? null, unread: active || Boolean(prev?.unread),
      lastUnreadSeq: Math.max(prev?.lastUnreadSeq ?? 0, seq),
      attentionCount: Math.max(prev?.attentionCount ?? 0, att),
      mentionCount: Math.max(prev?.mentionCount ?? 0, mentions),
    }
  }
  for (const sc of attention?.scopes ?? []) {
    const active = sc.ordinaryUnread || sc.attentionCount > 0
    upsert(sc.channelId, sc.serverId ?? null, sc.lastUnreadSeq, sc.attentionCount, 0, active)
  }
  for (const srv of servers) {
    for (const s of srv.unreadSources ?? []) upsert(s.channelId, srv.id, s.lastUnreadSeq, 0, 0, true)
    for (const s of srv.mentionSources ?? []) upsert(s.channelId, srv.id, s.lastSeq, s.count, s.count, true)
  }
  for (const dm of dms) if (dm.unread) upsert(dm.id, null, dm.lastUnreadSeq ?? 0, 0, 0, true)
  return unread
}

export const buildChannelMessagesState = (page: AlookMessagesPage): AlookStateChannelMessages => ({
  messages: [...page.messages].sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id)),
  profiles: indexById(page.profiles),
  hasMoreOlder: page.hasMoreOlder,
  hasMoreNewer: page.hasMoreNewer,
  olderCursor: page.olderCursor ?? null,
  newerCursor: page.newerCursor ?? null,
  latestSeq: page.latestSeq,
})

export function buildHydratedSnapshot(
  prev: AlookStateSnapshot,
  payload: AlookHydratePayload,
  hydratedAt: number,
): AlookStateSnapshot {
  const servers = indexById(payload.servers)
  const channels: Record<string, CommunityChannelResource> = {}
  const channelsByServer: Record<string, string[]> = {}
  for (const [sid, list] of Object.entries(payload.channelsByServer)) {
    for (const ch of list) channels[ch.id] = ch
    channelsByServer[sid] = sortChannelIds(list.map((c) => c.id), channels)
  }
  for (const dm of payload.dms.conversations) channels[dm.id] = dm.channel

  const online = new Set<string>(payload.friends?.presence?.online ?? [])
  const byServer: Record<string, string[]> = {}
  for (const [sid, read] of Object.entries(payload.presenceByServer ?? {})) {
    byServer[sid] = [...new Set(read.online)]
    for (const uid of read.online) online.add(uid)
  }
  const attention = payload.attention && !payload.attention.stale ? payload.attention : prev.attention
  const hasPresence = Boolean(payload.presenceByServer || payload.friends?.presence)

  return {
    phase: prev.phase, hydrated: true, hydratedAt, me: payload.me,
    serverIds: payload.servers.map((s) => s.id), servers, channels, channelsByServer,
    categoriesByServer: payload.categoriesByServer ?? prev.categoriesByServer,
    dms: payload.dms.conversations,
    friends: payload.friends ? buildFriendsState(payload.friends) : prev.friends,
    machines: payload.machines ? indexById(payload.machines) : prev.machines,
    bots: payload.bots ? indexById(payload.bots) : prev.bots,
    botRuntimes: prev.botRuntimes, botTasks: prev.botTasks,
    schedules: payload.schedules !== undefined ? payload.schedules : prev.schedules,
    attention, readState: attention?.readState ?? prev.readState,
    unreadByChannel: buildUnreadMap(payload.servers, payload.dms.conversations, attention),
    marks: payload.marks ? normalizeMarks(payload.marks) : prev.marks,
    presence: hasPresence ? { onlineUserIds: [...online], byServer } : prev.presence,
    messagesByChannel: filterByKeys(prev.messagesByChannel, channels),
    membersByServer: filterByKeys(prev.membersByServer, servers),
    membersByChannel: filterByKeys(prev.membersByChannel, channels),
  }
}

function reduceMessageCreate(state: AlookStateSnapshot, ev: Ev<"community:message.create">): ReduceResult {
  const { channelId, message } = ev
  const prevCh = state.channels[channelId]
  const loaded = state.messagesByChannel[channelId]
  const seen = loaded?.messages.some((m) => m.id === message.id) ?? false
  const fromOther = message.authorId !== state.me?.id

  let channels = state.channels
  if (prevCh) {
    const newer = !prevCh.lastMessageAt || message.createdAt > prevCh.lastMessageAt
    const inc = !seen && (Boolean(loaded) || newer) ? 1 : 0
    channels = {
      ...channels,
      [channelId]: {
        ...prevCh,
        lastMessageAt: newer ? message.createdAt : prevCh.lastMessageAt,
        messageCount: prevCh.messageCount + inc,
      },
    }
  }

  const dms = state.dms.some((d) => d.id === channelId)
    ? state.dms.map((d) => (
        d.id !== channelId
          ? d
          : {
              ...d,
              channel: channels[channelId] ?? d.channel,
              preview: message.content || d.preview,
              activityAt: message.createdAt > d.activityAt ? message.createdAt : d.activityAt,
              unread: fromOther || d.unread,
              lastUnreadSeq: fromOther ? Math.max(d.lastUnreadSeq ?? 0, message.seq) : d.lastUnreadSeq,
            }
      ))
    : state.dms

  const messagesByChannel = loaded
    ? {
        ...state.messagesByChannel,
        [channelId]: {
          ...loaded,
          messages: seen
            ? loaded.messages.map((m) => (m.id === message.id ? message : m))
            : [...loaded.messages, message].sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id)),
          profiles: { ...loaded.profiles, ...indexById(ev.profiles) },
          latestSeq: Math.max(loaded.latestSeq, message.seq),
        },
      }
    : state.messagesByChannel

  const prevU = state.unreadByChannel[channelId]
  const unreadByChannel = fromOther
    ? {
        ...state.unreadByChannel,
        [channelId]: {
          channelId,
          serverId: ev.serverId ?? prevCh?.serverId ?? prevU?.serverId ?? null,
          unread: true,
          lastUnreadSeq: Math.max(prevU?.lastUnreadSeq ?? 0, message.seq),
          attentionCount: prevU?.attentionCount ?? 0,
          mentionCount: prevU?.mentionCount ?? 0,
        },
      }
    : state.unreadByChannel

  return next({ ...state, channels, dms, messagesByChannel, unreadByChannel })
}

function reduceMessageMutation(
  state: AlookStateSnapshot,
  ev: Ev<
    | "community:message.updated"
    | "community:message.delete"
    | "community:reaction.add"
    | "community:reaction.remove"
  >,
): ReduceResult {
  const loaded = state.messagesByChannel[ev.channelId]
  if (ev.type === "community:message.delete") {
    const channels = patchKey(state.channels, ev.channelId, { lastMessageAt: ev.lastMessageAt })
    if (!loaded?.messages.some((m) => m.id === ev.messageId)) {
      return channels ? next({ ...state, channels }) : same(state)
    }
    return next({
      ...state,
      channels: channels ?? state.channels,
      messagesByChannel: {
        ...state.messagesByChannel,
        [ev.channelId]: { ...loaded, messages: loaded.messages.filter((m) => m.id !== ev.messageId) },
      },
    })
  }

  const idx = loaded ? loaded.messages.findIndex((m) => m.id === ev.messageId) : -1
  if (!loaded || idx < 0) return same(state)
  const target = loaded.messages[idx]!
  let updated: CommunityMessageResource

  if (ev.type === "community:message.updated") {
    updated = {
      ...target,
      ...(ev.approval !== undefined ? { approval: ev.approval } : {}),
      ...(ev.botCreation !== undefined ? { botCreation: ev.botCreation } : {}),
      ...(ev.serverSetup !== undefined ? { serverSetup: ev.serverSetup } : {}),
      ...(ev.botTrigger !== undefined ? { botTrigger: ev.botTrigger } : {}),
    }
  } else {
    const reactions = [...(target.reactions ?? [])]
    const rIdx = reactions.findIndex((r) => r.emoji === ev.emoji)
    if (ev.type === "community:reaction.add") {
      if (rIdx >= 0) {
        const cur = reactions[rIdx]!
        if (cur.userIds.includes(ev.userId)) return same(state)
        const userIds = [...cur.userIds, ev.userId]
        reactions[rIdx] = { ...cur, count: userIds.length, me: cur.me || ev.userId === state.me?.id, userIds }
      } else {
        reactions.push({ emoji: ev.emoji, count: 1, me: ev.userId === state.me?.id, userIds: [ev.userId] })
      }
    } else {
      const cur = rIdx >= 0 ? reactions[rIdx] : undefined
      if (!cur || !cur.userIds.includes(ev.userId)) return same(state)
      const userIds = cur.userIds.filter((id) => id !== ev.userId)
      if (userIds.length === 0) reactions.splice(rIdx, 1)
      else reactions[rIdx] = { ...cur, count: userIds.length, me: cur.me && ev.userId !== state.me?.id, userIds }
    }
    updated = { ...target, reactions }
  }
  return next({
    ...state,
    messagesByChannel: {
      ...state.messagesByChannel,
      [ev.channelId]: { ...loaded, messages: loaded.messages.map((m, i) => (i === idx ? updated : m)) },
    },
  })
}

function reduceChannelEvent(
  state: AlookStateSnapshot,
  ev: Ev<
    | "community:channel.create"
    | "community:channel.child_create"
    | "community:channel.update"
    | "community:channel.child_update"
    | "community:channel.delete"
    | "community:channel.reorder"
    | "community:channel_pin.changed"
    | "community:channel.membership.change"
  >,
): ReduceResult {
  if (ev.type === "community:channel.create" || ev.type === "community:channel.child_create") {
    const ch = ev.channel
    const channels = { ...state.channels, [ch.id]: ch }
    const existing = state.channelsByServer[ch.serverId ?? ""] ?? []
    const channelsByServer = ch.serverId
      ? { ...state.channelsByServer, [ch.serverId]: sortChannelIds([...existing, ch.id], channels) }
      : state.channelsByServer
    return next({ ...state, channels, channelsByServer })
  }
  if (ev.type === "community:channel.update" || ev.type === "community:channel.child_update") {
    const channels = patchKey(state.channels, ev.channelId, ev.changes)
    return channels ? next({ ...state, channels }) : same(state)
  }
  if (ev.type === "community:channel.delete") {
    if (!(ev.channelId in state.channels) && !(ev.channelId in state.messagesByChannel)) return same(state)
    const srvId = ev.serverId
    const srvChs = srvId ? state.channelsByServer[srvId] : undefined
    return next({
      ...state,
      channels: omitKey(state.channels, ev.channelId),
      messagesByChannel: omitKey(state.messagesByChannel, ev.channelId),
      membersByChannel: omitKey(state.membersByChannel, ev.channelId),
      unreadByChannel: omitKey(state.unreadByChannel, ev.channelId),
      channelsByServer: srvId && srvChs
        ? { ...state.channelsByServer, [srvId]: srvChs.filter((id) => id !== ev.channelId) }
        : state.channelsByServer,
      dms: state.dms.filter((dm) => dm.id !== ev.channelId),
    })
  }
  if (ev.type === "community:channel.reorder") {
    const channels = { ...state.channels }
    for (const item of ev.channels) {
      if (channels[item.id]) channels[item.id] = { ...channels[item.id]!, position: item.position }
    }
    const sorted = sortChannelIds(state.channelsByServer[ev.serverId] ?? [], channels)
    return next({ ...state, channels, channelsByServer: { ...state.channelsByServer, [ev.serverId]: sorted } })
  }
  if (ev.type === "community:channel_pin.changed") {
    const channels = patchKey(state.channels, ev.channelId, { pinnedAt: ev.pinnedAt })
    if (!channels && !state.dms.some((dm) => dm.id === ev.channelId)) return same(state)
    const dms = state.dms.map((dm) => (
      dm.id === ev.channelId
        ? { ...dm, pinnedAt: ev.pinnedAt, channel: { ...dm.channel, pinnedAt: ev.pinnedAt } }
        : dm
    ))
    return next({ ...state, channels: channels ?? state.channels, dms })
  }
  const members = state.membersByChannel[ev.channelId]
  if (!members) return same(state)
  const hit = (m: CommunityMemberRelation) => m.userId === ev.userId && m.relation === ev.relation
  if (!ev.present) {
    if (!members.some(hit)) return same(state)
    const remaining = members.filter((m) => !hit(m))
    return next({ ...state, membersByChannel: { ...state.membersByChannel, [ev.channelId]: remaining } })
  }
  if (members.some(hit)) return same(state)
  const added: CommunityMemberRelation = {
    channelId: ev.channelId, userId: ev.userId, relation: ev.relation,
    source: "explicit", isCreator: false, role: null, memberId: null,
  }
  return next({ ...state, membersByChannel: { ...state.membersByChannel, [ev.channelId]: [...members, added] } })
}

function reduceServerAndMemberEvent(
  state: AlookStateSnapshot,
  ev: Ev<
    | "community:server.update"
    | "community:server.delete"
    | "community:member.join"
    | "community:member.leave"
    | "community:member.update"
  >,
): ReduceResult {
  if (ev.type === "community:server.update") {
    const servers = patchKey(state.servers, ev.serverId, ev.changes)
    return servers ? next({ ...state, servers }) : same(state)
  }
  if (ev.type === "community:server.delete") {
    if (!(ev.serverId in state.servers)) return same(state)
    const channels = { ...state.channels }
    for (const cid of state.channelsByServer[ev.serverId] ?? []) delete channels[cid]
    return next({
      ...state,
      serverIds: state.serverIds.filter((id) => id !== ev.serverId),
      servers: omitKey(state.servers, ev.serverId), channels,
      channelsByServer: omitKey(state.channelsByServer, ev.serverId),
      categoriesByServer: omitKey(state.categoriesByServer, ev.serverId),
      membersByServer: omitKey(state.membersByServer, ev.serverId),
      messagesByChannel: filterByKeys(state.messagesByChannel, channels),
      membersByChannel: filterByKeys(state.membersByChannel, channels),
      unreadByChannel: filterByKeys(state.unreadByChannel, channels),
      presence: { ...state.presence, byServer: omitKey(state.presence.byServer, ev.serverId) },
    })
  }
  const members = state.membersByServer[ev.serverId]
  if (!members) return same(state)
  if (ev.type === "community:member.join") {
    if (members.some((m) => m.userId === ev.member.userId)) return same(state)
    const joined: ServerMember = {
      ...ev.member, statusEmoji: null, statusText: null,
      role: ev.member.role as ServerMember["role"], status: ev.online ? "online" : "offline", sub: "",
    }
    return next({ ...state, membersByServer: { ...state.membersByServer, [ev.serverId]: [...members, joined] } })
  }
  if (ev.type === "community:member.leave") {
    if (!members.some((m) => m.userId === ev.userId)) return same(state)
    const remaining = members.filter((m) => m.userId !== ev.userId)
    return next({ ...state, membersByServer: { ...state.membersByServer, [ev.serverId]: remaining } })
  }
  const role = ev.changes.role as ServerMember["role"] | undefined
  const match = (m: ServerMember) => m.id === ev.memberId || (ev.userId !== undefined && m.userId === ev.userId)
  if (!role || !members.some(match)) return same(state)
  return next({
    ...state,
    membersByServer: { ...state.membersByServer, [ev.serverId]: members.map((m) => (match(m) ? { ...m, role } : m)) },
  })
}

function reducePresenceAndIdentityEvent(
  state: AlookStateSnapshot,
  ev: Ev<
    | "community:presence.update"
    | "community:presence.snapshot"
    | "community:status.update"
    | "community:identity.update"
    | "community:profile.update"
  >,
): ReduceResult {
  if (ev.type === "community:presence.update") {
    if (ev.online === state.presence.onlineUserIds.includes(ev.userId)) return same(state)
    const onlineUserIds = toggleList(state.presence.onlineUserIds, ev.userId, ev.online)
    const byServer = { ...state.presence.byServer }
    for (const [sid, members] of Object.entries(state.membersByServer)) {
      if (members.some((m) => m.userId === ev.userId)) {
        byServer[sid] = toggleList(byServer[sid] ?? [], ev.userId, ev.online)
      }
    }
    const bots = patchKey(state.bots, ev.userId, { presence: ev.online ? "online" : "offline" }) ?? state.bots
    return next({ ...state, bots, presence: { onlineUserIds, byServer } })
  }
  if (ev.type === "community:presence.snapshot") {
    const online = new Set(state.presence.onlineUserIds)
    for (const uid of ev.scopeUserIds ?? []) online.delete(uid)
    for (const uid of ev.onlineUserIds) online.add(uid)
    const byServer = ev.serverId
      ? { ...state.presence.byServer, [ev.serverId]: [...new Set(ev.onlineUserIds)] }
      : state.presence.byServer
    let bots = state.bots
    for (const e of ev.botStatuses ?? []) {
      bots = patchKey(bots, e.userId, { statusEmoji: e.statusEmoji, statusText: e.statusText }) ?? bots
    }
    return next({ ...state, bots, presence: { onlineUserIds: [...online], byServer } })
  }
  const isMe = state.me?.id === ev.userId
  if (!isMe && !(ev.userId in state.bots)) return same(state)
  if (ev.type === "community:status.update") {
    const p = { statusEmoji: ev.statusEmoji, statusText: ev.statusText }
    return next({
      ...state,
      me: isMe && state.me ? { ...state.me, ...p } : state.me,
      bots: patchKey(state.bots, ev.userId, p) ?? state.bots,
    })
  }
  if (ev.type === "community:identity.update") {
    return next({
      ...state,
      me: isMe && state.me ? { ...state.me, avatar: ev.avatar, avatarVersion: ev.avatarVersion } : state.me,
      bots: patchKey(state.bots, ev.userId, { image: ev.avatar, avatarVersion: ev.avatarVersion }) ?? state.bots,
    })
  }
  const mePatch = { name: ev.name, discriminator: ev.discriminator, aboutMe: ev.aboutMe, bannerColor: ev.bannerColor }
  return next({
    ...state,
    me: isMe && state.me ? { ...state.me, ...mePatch } : state.me,
    bots: patchKey(state.bots, ev.userId, { name: ev.name, discriminator: ev.discriminator }) ?? state.bots,
  })
}

export function applyStreamEvent(state: AlookStateSnapshot, rawEvent: AlookStreamMessage): ReduceResult {
  const ev = rawEvent as CommunityWsEvent
  switch (ev.type) {
    case "community:message.create":
      return reduceMessageCreate(state, ev)
    case "community:message.updated":
    case "community:message.delete":
    case "community:reaction.add":
    case "community:reaction.remove":
      return reduceMessageMutation(state, ev)
    case "community:channel.create":
    case "community:channel.child_create":
    case "community:channel.update":
    case "community:channel.child_update":
    case "community:channel.delete":
    case "community:channel.reorder":
    case "community:channel_pin.changed":
    case "community:channel.membership.change":
      return reduceChannelEvent(state, ev)
    case "community:category.create":
    case "community:category.update":
    case "community:category.delete":
    case "community:category.reorder": {
      const list = state.categoriesByServer[ev.serverId] ?? []
      let updated: CommunityCategoryResource[] | null = null
      if (ev.type === "community:category.create") {
        updated = sortByPos([...list.filter((c) => c.id !== ev.category.id), ev.category])
      } else if (ev.type === "community:category.update" && list.some((c) => c.id === ev.categoryId)) {
        updated = sortByPos(list.map((c) => (c.id === ev.categoryId ? { ...c, ...ev.changes } : c)))
      } else if (ev.type === "community:category.delete" && list.some((c) => c.id === ev.categoryId)) {
        updated = list.filter((c) => c.id !== ev.categoryId)
      } else if (ev.type === "community:category.reorder") {
        const pos = new Map(ev.categories.map((c) => [c.id, c.position]))
        updated = sortByPos(list.map((c) => (pos.has(c.id) ? { ...c, position: pos.get(c.id)! } : c)))
      }
      return updated
        ? next({ ...state, categoriesByServer: { ...state.categoriesByServer, [ev.serverId]: updated } })
        : same(state)
    }
    case "community:server.update":
    case "community:server.delete":
    case "community:member.join":
    case "community:member.leave":
    case "community:member.update":
      return reduceServerAndMemberEvent(state, ev)
    case "community:presence.update":
    case "community:presence.snapshot":
    case "community:status.update":
    case "community:identity.update":
    case "community:profile.update":
      return reducePresenceAndIdentityEvent(state, ev)
    case "community:machine.created":
    case "community:machine.updated":
      return next({ ...state, machines: { ...state.machines, [ev.machine.id]: ev.machine } })
    case "community:machine.status": {
      const machines = patchKey(state.machines, ev.machineId, { status: ev.status, lastSeenAt: ev.lastSeenAt })
      return machines ? next({ ...state, machines }) : same(state)
    }
    case "community:machine.removed":
      return ev.machineId in state.machines
        ? next({ ...state, machines: omitKey(state.machines, ev.machineId) })
        : same(state)
    case "community:bot.runtime_snapshot":
      return next({ ...state, botRuntimes: Object.fromEntries(ev.bots.map((b) => [b.botId, b])) })
    case "community:bot.runtime_update": {
      const botRuntimes = { ...state.botRuntimes }
      for (const entry of ev.bots) botRuntimes[entry.botId] = entry
      for (const id of ev.removedBotIds ?? []) delete botRuntimes[id]
      return next({ ...state, botRuntimes })
    }
    case "community:bot.model_changed": {
      const bots = patchKey(state.bots, ev.botId, { runtimeConfigRevision: ev.runtimeConfigRevision })
      return bots ? next({ ...state, bots }) : same(state)
    }
    case "community:bot_task.update": {
      const { botId, channelId, messageId, state: taskState, updatedAt } = ev
      return next({
        ...state,
        botTasks: { ...state.botTasks, [messageId]: { botId, channelId, messageId, state: taskState, updatedAt } },
      })
    }
    case "community:unread.bump":
    case "community:mention.create": {
      const channelId = ev.channelId
      if (!channelId) return same(state)
      const prev = state.unreadByChannel[channelId]
      const inc = ev.type === "community:mention.create" || ev.isMention ? 1 : 0
      const serverId = ev.type === "community:unread.bump"
        ? ev.serverId ?? prev?.serverId ?? null
        : state.channels[channelId]?.serverId ?? prev?.serverId ?? null
      return next({
        ...state,
        unreadByChannel: {
          ...state.unreadByChannel,
          [channelId]: {
            channelId,
            serverId,
            unread: true,
            lastUnreadSeq: prev?.lastUnreadSeq ?? 0,
            attentionCount: (prev?.attentionCount ?? 0) + inc,
            mentionCount: (prev?.mentionCount ?? 0) + inc,
          },
        },
      })
    }
    case "community:read_state.advanced":
      return state.readState && ev.revision <= state.readState.revision ? same(state) : same(state, "attention")
    case "community:inbox.changed":
      return same(state, "inbox")
    case "community:server_rail.changed":
      return same(state, "servers")
    case "community:schedule.changed":
      return same(state, "schedules")
    case "community:friend.request":
    case "community:friend.accept":
    case "community:friend.reject":
    case "community:friend.remove":
    case "community:friend.block":
      return same(state, "friends")
    default:
      return same(state)
  }
}

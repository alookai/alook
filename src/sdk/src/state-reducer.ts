import type {
  AccountAttentionSnapshot, CommunityChannelResource, CommunityMemberRelation,
  CommunityMessageResource, CommunityRole, CommunitySelfProfileRead, CommunityWsEvent,
} from "@alook/shared"
import type { AlookMessagesPage } from "./domains/messages"
import type {
  AlookStateBot, AlookStateChannelMessages, AlookStateMarkItem, AlookStateServerMember, AlookStateSnapshot,
  AlookStateUnreadEntry,
} from "./state"
import type { AlookStreamMessage } from "./stream"

type Dict<T> = Readonly<Record<string, T>>
type Ev<K extends CommunityWsEvent["type"]> = Extract<CommunityWsEvent, { type: K }>
type MarkWire = Omit<AlookStateMarkItem, "messageId"> & { m: { id: string } }
export type StateRefreshHint =
  | "attention"
  | "inbox"
  | "marks"
  | "friends"
  | "servers"
  | "schedules"
  | "dms"
  | "bots"

const ROLES = new Set<string>(["owner", "admin", "member"])
const toRole = (v: string | undefined): CommunityRole | null => (v && ROLES.has(v) ? (v as CommunityRole) : null)
export const byId = <T extends { id: string }>(xs: readonly T[]): Record<string, T> =>
  Object.fromEntries(xs.map((x) => [x.id, x]))
export const filterKeys = <T>(m: Dict<T>, valid: Dict<unknown>): Record<string, T> =>
  Object.fromEntries(Object.entries(m).filter(([k]) => k in valid))
export const sortChIds = (ids: readonly string[], ch: Dict<CommunityChannelResource>): string[] =>
  [...new Set(ids)].sort((a, b) => (ch[a]?.position ?? 0) - (ch[b]?.position ?? 0) || a.localeCompare(b))
const setKey = <T>(m: Dict<T>, k: string, v: T): Record<string, T> => ({ ...m, [k]: v })
const omitKey = <T>(m: Dict<T>, k: string) => Object.fromEntries(Object.entries(m).filter(([key]) => key !== k))
const patchKey = <T>(m: Dict<T>, k: string, p: Partial<T>) => (m[k] ? { ...m, [k]: { ...m[k]!, ...p } } : null)
const bySeq = (a: CommunityMessageResource, b: CommunityMessageResource) => a.seq - b.seq || a.id.localeCompare(b.id)
const removeBy = <T>(xs: readonly T[], p: (x: T) => boolean) => (xs.some(p) ? xs.filter((x) => !p(x)) : null)
const replaceBy = <T>(xs: readonly T[], p: (x: T) => boolean, fn: (x: T) => T) =>
  xs.some(p) ? xs.map((x) => (p(x) ? fn(x) : x)) : null
const toggle = (xs: readonly string[], id: string, add: boolean) =>
  add ? (xs.includes(id) ? [...xs] : [...xs, id]) : xs.filter((x) => x !== id)
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i])

const patchIn = <K extends "servers" | "channels" | "machines" | "bots">(
  s: AlookStateSnapshot, f: K, id: string, p: Partial<AlookStateSnapshot[K][string]>,
): AlookStateSnapshot => {
  const next = patchKey(s[f] as Dict<AlookStateSnapshot[K][string]>, id, p)
  return next ? { ...s, [f]: next } : s
}

const setList = <K extends "membersByServer" | "membersByChannel">(
  s: AlookStateSnapshot,
  f: K,
  k: string,
  fn: (l: AlookStateSnapshot[K][string]) => AlookStateSnapshot[K][string] | null,
): AlookStateSnapshot => {
  const map = s[f] as Dict<AlookStateSnapshot[K][string]>
  const next = map[k] ? fn(map[k]!) : null
  return next ? { ...s, [f]: setKey(map, k, next) } : s
}

export const createEmptyStateSnapshot = (): AlookStateSnapshot => ({
  phase: "disconnected", hydrated: false, hydratedAt: null, me: null, servers: {}, channels: {}, channelsByServer: {},
  categoriesByServer: {}, dms: [], friends: { accepted: [], pending: [], blocked: [], profiles: {} }, machines: {},
  bots: {}, schedules: null, attention: null, unreadByChannel: {}, marks: [],
  presence: { onlineUserIds: [], byServer: {} }, messagesByChannel: {}, membersByServer: {}, membersByChannel: {},
})

export function applyAttentionSnapshot(
  state: AlookStateSnapshot,
  attention: (AccountAttentionSnapshot & { stale?: boolean }) | null,
  marksRes?: { marked: MarkWire[]; stale?: boolean },
  seenMentions?: Set<string>,
): AlookStateSnapshot {
  const prevRev = state.attention?.readState?.revision
  const nextRev = attention?.readState?.revision
  const regressed = prevRev !== undefined && nextRev !== undefined && nextRev < prevRev
  const fresh = attention && !attention.stale && !regressed ? attention : null
  const mc = new Map<string, number>()
  if (fresh) {
    seenMentions?.clear()
    for (const i of fresh.items) {
      if (i.kind === "mention") {
        if (i.scopeId) mc.set(i.scopeId, (mc.get(i.scopeId) ?? 0) + 1)
        if (i.messageId) seenMentions?.add(i.messageId)
      }
    }
  }
  const unreadByChannel = fresh
    ? Object.fromEntries(fresh.scopes.filter((sc) => sc.ordinaryUnread || sc.attentionCount > 0).map(
        (sc): [string, AlookStateUnreadEntry] => [sc.channelId, {
          channelId: sc.channelId, serverId: sc.serverId ?? null, unread: true,
          lastUnreadSeq: sc.lastUnreadSeq, attentionCount: sc.attentionCount, mentionCount: mc.get(sc.channelId) ?? 0,
        }],
      ))
    : state.unreadByChannel
  const dms = fresh
    ? state.dms.map((dm) => {
        const u = unreadByChannel[dm.id]
        const next = Boolean(u?.unread)
        return dm.unread === next && (!next || dm.lastUnreadSeq === u?.lastUnreadSeq)
          ? dm : { ...dm, unread: next, lastUnreadSeq: next ? u?.lastUnreadSeq : undefined }
      })
    : state.dms
  const marks = marksRes && !marksRes.stale
    ? marksRes.marked.map(({ m, ...rest }) => ({ ...rest, messageId: m.id }))
    : state.marks
  return { ...state, attention: fresh ?? state.attention, unreadByChannel, dms, marks }
}

export function mergeMessagesPage(
  prev: AlookStateChannelMessages | undefined, page: AlookMessagesPage, older: boolean,
): AlookStateChannelMessages {
  const map = new Map(page.messages.map((m) => [m.id, m]))
  for (const m of prev?.messages ?? []) if (older || (m.seq > page.latestSeq && !map.has(m.id))) map.set(m.id, m)
  return {
    messages: [...map.values()].sort(bySeq), profiles: { ...(prev?.profiles ?? {}), ...byId(page.profiles) },
    hasMoreOlder: page.hasMoreOlder, hasMoreNewer: prev && older ? prev.hasMoreNewer : page.hasMoreNewer,
    olderCursor: page.olderCursor ?? null, newerCursor: prev && older ? prev.newerCursor : (page.newerCursor ?? null),
    latestSeq: Math.max(prev?.latestSeq ?? 0, page.latestSeq),
  }
}

const pruneChannels = (
  s: AlookStateSnapshot, keep: (id: string, c: CommunityChannelResource) => boolean, extra: Partial<AlookStateSnapshot>,
): AlookStateSnapshot => {
  const channels = Object.fromEntries(Object.entries(s.channels).filter(([id, c]) => keep(id, c)))
  return {
    ...s, channels, dms: s.dms.filter((d) => d.id in channels),
    messagesByChannel: filterKeys(s.messagesByChannel, channels),
    membersByChannel: filterKeys(s.membersByChannel, channels),
    unreadByChannel: filterKeys(s.unreadByChannel, channels), ...extra,
  }
}

const evictServer = (s: AlookStateSnapshot, sid: string): AlookStateSnapshot => sid in s.servers
  ? pruneChannels(s, (_id, c) => c.serverId !== sid, {
      servers: omitKey(s.servers, sid), channelsByServer: omitKey(s.channelsByServer, sid),
      categoriesByServer: omitKey(s.categoriesByServer, sid), membersByServer: omitKey(s.membersByServer, sid),
      marks: s.marks.filter((m) => m.serverId !== sid),
      presence: { ...s.presence, byServer: omitKey(s.presence.byServer, sid) },
    })
  : s

const patchMsg = (
  s: AlookStateSnapshot, chId: string, msgId: string,
  fn: (m: CommunityMessageResource) => CommunityMessageResource | null,
): AlookStateSnapshot => {
  const loaded = s.messagesByChannel[chId]
  const target = loaded?.messages.find((m) => m.id === msgId)
  const updated = target ? fn(target) : null
  if (!loaded || !updated) return s
  const messages = loaded.messages.map((m) => (m.id === msgId ? updated : m))
  return { ...s, messagesByChannel: setKey(s.messagesByChannel, chId, { ...loaded, messages }) }
}

const applyReaction = (
  s: AlookStateSnapshot, ev: { channelId: string; messageId: string; userId: string; emoji: string }, add: boolean,
): AlookStateSnapshot => patchMsg(s, ev.channelId, ev.messageId, (m) => {
  const rx = [...(m.reactions ?? [])]
  const i = rx.findIndex((r) => r.emoji === ev.emoji)
  const cur = i >= 0 ? rx[i] : undefined
  if (add && cur?.userIds.includes(ev.userId)) return null
  if (!add && (!cur || (!cur.userIds.includes(ev.userId) && cur.count <= cur.userIds.length))) return null
  const count = (cur?.count ?? 0) + (add ? 1 : -1)
  if (count <= 0) rx.splice(i, 1)
  else {
    const userIds = add
      ? !cur ? [ev.userId] : cur.userIds.length < 10 ? [...cur.userIds, ev.userId] : cur.userIds
      : cur!.userIds.filter((id) => id !== ev.userId)
    const entry = { emoji: ev.emoji, count, me: ev.userId === s.me?.id ? add : Boolean(cur?.me), userIds }
    if (cur) rx[i] = entry
    else rx.push(entry)
  }
  return { ...m, reactions: rx }
})

const patchUser = (
  s: AlookStateSnapshot, uid: string, meP: Partial<CommunitySelfProfileRead>, botP: Partial<AlookStateBot>,
): AlookStateSnapshot => {
  const isMe = s.me?.id === uid
  const bots = patchKey(s.bots, uid, botP)
  return isMe || bots ? { ...s, me: isMe && s.me ? { ...s.me, ...meP } : s.me, bots: bots ?? s.bots } : s
}

const mergeUnread = (s: AlookStateSnapshot, chId: string, srvId: string | null, inc: number) => {
  const prev = s.unreadByChannel[chId]
  return prev?.unread && inc === 0 ? s : {
    ...s,
    unreadByChannel: setKey(s.unreadByChannel, chId, {
      channelId: chId, serverId: srvId ?? s.channels[chId]?.serverId ?? prev?.serverId ?? null, unread: true,
      lastUnreadSeq: prev?.lastUnreadSeq ?? 0, attentionCount: (prev?.attentionCount ?? 0) + inc,
      mentionCount: (prev?.mentionCount ?? 0) + inc,
    }),
  }
}

// Mirrors active presets in src/shared/src/community/bot-activity-presets.ts without importing Zod.
const ACTIVE_BOT_STATUSES = new Set([
  "🌀\0Waking up", "🌙\0Wrapping up", "⚡\0Working", "🛠️\0Cooking",
  "🧠\0Thinking", "🔧\0Tinkering", "🚀\0Building", "🔥\0Crafting",
  "⚡\0Working on it", "🧠\0Thinking hard", "🚀\0On it", "🔥\0In the zone",
])

const isActiveBotStatus = (emoji: string | null | undefined, text: string | null | undefined): boolean =>
  typeof emoji === "string" && typeof text === "string" && ACTIVE_BOT_STATUSES.has(`${emoji}\0${text}`)

const clearStaleBotActivityPatch = (bot: AlookStateBot): Partial<AlookStateBot> => (
  isActiveBotStatus(bot.statusEmoji, bot.statusText)
    ? { statusEmoji: null, statusText: null }
    : {}
)

const patchBotIfChanged = (
  bots: Dict<AlookStateBot>,
  botId: string,
  patch: Partial<AlookStateBot>,
): Dict<AlookStateBot> => {
  const existing = bots[botId]
  if (
    !existing
    || ((patch.presence === undefined || patch.presence === existing.presence)
      && (patch.statusEmoji === undefined || patch.statusEmoji === existing.statusEmoji)
      && (patch.statusText === undefined || patch.statusText === existing.statusText))
  ) {
    return bots
  }
  return patchKey(bots, botId, patch) ?? bots
}

const REFRESH_HINTS: Partial<Record<CommunityWsEvent["type"], StateRefreshHint>> = {
  "community:inbox.changed": "inbox", "community:server_rail.changed": "servers",
  "community:channel.reorder": "servers", "community:category.create": "servers",
  "community:category.update": "servers", "community:category.delete": "servers",
  "community:category.reorder": "servers", "community:schedule.changed": "schedules",
  "community:friend.request": "friends", "community:friend.accept": "friends",
  "community:friend.reject": "friends",
  "community:friend.remove": "friends",
  "community:friend.block": "friends",
  "community:friend.unblock": "friends",
}
const MSG_UPDATE_KEYS = ["approval", "botCreation", "serverSetup", "botTrigger"] as const
type HandlerResult = AlookStateSnapshot | { state: AlookStateSnapshot; refresh?: StateRefreshHint }
type Handlers = {
  [K in CommunityWsEvent["type"]]?: (s: AlookStateSnapshot, ev: Ev<K>, seen: Set<string>) => HandlerResult
}

const HANDLERS: Handlers = {
  "community:message.create": (s, ev) => {
    const { channelId, message } = ev
    const prevCh = s.channels[channelId]
    const loaded = s.messagesByChannel[channelId]
    const existing = loaded?.messages.find((m) => m.id === message.id)
    if (existing && existing.content === message.content && existing.seq === message.seq) return s
    if (!prevCh && !ev.serverId) return { state: s, refresh: "dms" }
    const newer = prevCh ? !prevCh.lastMessageAt || message.createdAt > prevCh.lastMessageAt : false
    const channels = prevCh ? setKey(s.channels, channelId, {
      ...prevCh, lastMessageAt: newer ? message.createdAt : prevCh.lastMessageAt,
      messageCount: prevCh.messageCount + (!existing && (Boolean(loaded) || newer) ? 1 : 0),
    }) : s.channels
    const dms = replaceBy(s.dms, (d) => d.id === channelId, (d) => ({
      ...d, channel: channels[channelId] ?? d.channel, preview: message.content || d.preview,
      activityAt: message.createdAt > d.activityAt ? message.createdAt : d.activityAt,
    })) ?? s.dms
    const messagesByChannel = loaded ? setKey(s.messagesByChannel, channelId, {
      ...loaded, latestSeq: Math.max(loaded.latestSeq, message.seq),
      profiles: { ...loaded.profiles, ...byId(ev.profiles) },
      messages: existing
        ? loaded.messages.map((m) => (m.id === message.id ? message : m))
        : [...loaded.messages, message].sort(bySeq),
    }) : s.messagesByChannel
    return { ...s, channels, dms, messagesByChannel }
  },
  "community:message.updated": (s, ev) => patchMsg(s, ev.channelId, ev.messageId, (m) => {
    const updates = Object.fromEntries(
      MSG_UPDATE_KEYS.filter((k) => ev[k] !== undefined).map((k) => [k, ev[k]]),
    )
    const nextApproval = ev.emailSendApproval
    if (nextApproval === undefined) return { ...m, ...updates }
    const existing = Array.isArray(m.embeds) ? m.embeds : []
    const matches = (item: unknown) =>
      Boolean(
        item
        && typeof item === "object"
        && (item as { kind?: unknown }).kind === "email_send_approval"
        && (item as { approvalId?: unknown }).approvalId === nextApproval.approvalId,
      )
    const embeds = existing.some(matches)
      ? existing.map((item) => (matches(item) ? nextApproval : item))
      : [...existing, nextApproval]
    return { ...m, ...updates, embeds }
  }),
  "community:message.delete": (s, ev) => {
    const prevCh = s.channels[ev.channelId]
    const loaded = s.messagesByChannel[ev.channelId]
    const nextMsgs = loaded ? removeBy(loaded.messages, (m) => m.id === ev.messageId) : null
    const nextMarks = removeBy(s.marks, (m) => m.messageId === ev.messageId)
    if (!prevCh && !nextMsgs && !nextMarks) return s
    return {
      ...s, marks: nextMarks ?? s.marks,
      channels: prevCh ? setKey(s.channels, ev.channelId, {
        ...prevCh, lastMessageAt: ev.lastMessageAt, messageCount: Math.max(0, prevCh.messageCount - 1),
      }) : s.channels,
      messagesByChannel: nextMsgs && loaded
        ? setKey(s.messagesByChannel, ev.channelId, { ...loaded, messages: nextMsgs }) : s.messagesByChannel,
    }
  },
  "community:message_mark.changed": (s, ev) => {
    const nextMarks = !ev.marked ? removeBy(s.marks, (m) => m.messageId === ev.messageId) : null
    return { state: nextMarks ? { ...s, marks: nextMarks } : s, refresh: "marks" }
  },
  "community:reaction.add": (s, ev) => applyReaction(s, ev, true),
  "community:reaction.remove": (s, ev) => applyReaction(s, ev, false),
  "community:channel.create": (s, ev) => {
    const channels = setKey(s.channels, ev.channel.id, ev.channel)
    const ids = sortChIds([...(s.channelsByServer[ev.serverId] ?? []), ev.channel.id], channels)
    return { ...s, channels, channelsByServer: setKey(s.channelsByServer, ev.serverId, ids) }
  },
  "community:channel.child_create": (s, ev) => ({ ...s, channels: setKey(s.channels, ev.channel.id, ev.channel) }),
  "community:channel.child_update": (s, ev) => patchIn(s, "channels", ev.channelId, ev.changes),
  "community:channel.update": (s, ev) => {
    const channels = patchKey(s.channels, ev.channelId, ev.changes)
    if (!channels) return s
    const ch = channels[ev.channelId]!
    const dms = replaceBy(s.dms, (d) => d.id === ev.channelId, (d) =>
      "kind" in d ? { ...d, name: ch.name, channel: ch } : { ...d, channel: ch }) ?? s.dms
    return { ...s, channels, dms }
  },
  "community:channel.delete": (s, ev) => {
    const removedIds = new Set<string>([ev.channelId])
    for (const [id, ch] of Object.entries(s.channels)) {
      if (ch.parentChannelId === ev.channelId) removedIds.add(id)
    }
    const nextMarks = removeBy(
      s.marks,
      (m) => removedIds.has(m.channelId) || m.parentChannelId === ev.channelId,
    )
    const hasRemovedChannel = [...removedIds].some(
      (id) =>
        id in s.channels
        || id in s.messagesByChannel
        || id in s.membersByChannel
        || id in s.unreadByChannel,
    )
    if (!hasRemovedChannel && !nextMarks) return s
    const srvChs = ev.serverId ? s.channelsByServer[ev.serverId] : undefined
    return pruneChannels(s, (id) => !removedIds.has(id), {
      marks: nextMarks ?? s.marks,
      channelsByServer: ev.serverId && srvChs
        ? setKey(s.channelsByServer, ev.serverId, srvChs.filter((id) => !removedIds.has(id)))
        : s.channelsByServer,
    })
  },
  "community:channel_pin.changed": (s, ev) => {
    const channels = patchKey(s.channels, ev.channelId, { pinnedAt: ev.pinnedAt })
    const dms = replaceBy(s.dms, (d) => d.id === ev.channelId, (d) => ({
      ...d, pinnedAt: ev.pinnedAt, channel: { ...d.channel, pinnedAt: ev.pinnedAt },
    }))
    return !channels && !dms ? s : { ...s, channels: channels ?? s.channels, dms: dms ?? s.dms }
  },
  "community:channel.membership.change": (s, ev) => setList(s, "membersByChannel", ev.channelId, (list) => {
    const hit = (m: CommunityMemberRelation) => m.userId === ev.userId && m.relation === ev.relation
    return ev.present
      ? list.some(hit) ? null : [...list, {
          channelId: ev.channelId, userId: ev.userId, relation: ev.relation,
          source: "explicit" as const, isCreator: false, role: null, memberId: null,
        }]
      : removeBy(list, hit)
  }),
  "community:server.update": (s, ev) => patchIn(s, "servers", ev.serverId, ev.changes),
  "community:server.delete": (s, ev) => evictServer(s, ev.serverId),
  "community:member.join": (s, ev) => {
    const role = toRole(ev.member.role)
    if (!role) return s
    const joined: AlookStateServerMember = {
      ...ev.member, statusEmoji: null, statusText: null, role, status: ev.online ? "online" : "offline", sub: "",
    }
    return setList(s, "membersByServer", ev.serverId, (l) =>
      l.some((m) => m.userId === ev.member.userId) ? null : [...l, joined])
  },
  "community:member.leave": (s, ev) => ev.userId === s.me?.id
    ? evictServer(s, ev.serverId)
    : setList(s, "membersByServer", ev.serverId, (l) => removeBy(l, (m) => m.userId === ev.userId)),
  "community:member.update": (s, ev) => {
    const role = toRole(ev.changes.role)
    return !role ? s : setList(s, "membersByServer", ev.serverId, (l) =>
      replaceBy(l, (m) => m.id === ev.memberId || (ev.userId !== undefined && m.userId === ev.userId), (m) => ({
        ...m, role,
      })))
  },
  "community:presence.update": (s, ev) => {
    const onlineUserIds = toggle(s.presence.onlineUserIds, ev.userId, ev.online)
    const byServer = { ...s.presence.byServer }
    let changed = !same(s.presence.onlineUserIds, onlineUserIds)
    for (const sid of Object.keys(s.servers)) {
      const prev = byServer[sid] ?? []
      const rel = s.membersByServer[sid]?.some((m) => m.userId === ev.userId)
        ?? (ev.userId === s.me?.id || (!ev.online && prev.includes(ev.userId)))
      const next = rel ? toggle(prev, ev.userId, ev.online) : prev
      if (rel && !same(prev, next)) {
        byServer[sid] = next
        changed = true
      }
    }
    const prevBot = s.bots[ev.userId]
    const bots = prevBot
      ? patchBotIfChanged(s.bots, ev.userId, {
          presence: ev.online ? "online" : "offline",
          ...(!ev.online ? clearStaleBotActivityPatch(prevBot) : {}),
        })
      : s.bots
    return changed || bots !== s.bots
      ? { ...s, bots, presence: { onlineUserIds, byServer } }
      : s
  },
  "community:presence.snapshot": (s, ev) => {
    const online = new Set(s.presence.onlineUserIds)
    const onlineInSnapshot = new Set(ev.onlineUserIds)
    const scopeSet = new Set(ev.scopeUserIds ?? [])
    for (const uid of scopeSet) online.delete(uid)
    for (const uid of ev.onlineUserIds) online.add(uid)
    const byServer = ev.serverId
      ? setKey(s.presence.byServer, ev.serverId, [...new Set(ev.onlineUserIds)])
      : s.presence.byServer
    let bots = s.bots
    const statusById = ev.botStatuses !== undefined
      ? new Map(ev.botStatuses.map((e) => [e.userId, e]))
      : null
    const covered = new Set<string>([
      ...scopeSet,
      ...ev.onlineUserIds,
      ...(ev.botStatuses?.map((e) => e.userId) ?? []),
    ])
    for (const uid of covered) {
      const existing = bots[uid]
      if (!existing) continue
      const isOnline = onlineInSnapshot.has(uid)
      const statusEntry = statusById?.get(uid)
      const statusPatch: Partial<AlookStateBot> = statusEntry
        ? { statusEmoji: statusEntry.statusEmoji, statusText: statusEntry.statusText }
        : (statusById !== null || !isOnline)
          ? clearStaleBotActivityPatch(existing)
          : {}
      bots = patchBotIfChanged(bots, uid, {
        ...(scopeSet.has(uid) || isOnline ? { presence: isOnline ? "online" : "offline" } : {}),
        ...statusPatch,
      })
    }
    return { ...s, bots, presence: { onlineUserIds: [...online], byServer } }
  },
  "community:status.update": (s, ev) => {
    const p = { statusEmoji: ev.statusEmoji, statusText: ev.statusText }
    return patchUser(s, ev.userId, p, p)
  },
  "community:identity.update": (s, ev) => patchUser(
    s, ev.userId, { avatar: ev.avatar, avatarVersion: ev.avatarVersion },
    { image: ev.avatar, avatarVersion: ev.avatarVersion },
  ),
  "community:profile.update": (s, ev) => patchUser(
    s, ev.userId,
    { name: ev.name, discriminator: ev.discriminator, aboutMe: ev.aboutMe, bannerColor: ev.bannerColor },
    { name: ev.name, discriminator: ev.discriminator },
  ),
  "community:machine.created": (s, ev) => ({ ...s, machines: setKey(s.machines, ev.machine.id, ev.machine) }),
  "community:machine.updated": (s, ev) => ({ ...s, machines: setKey(s.machines, ev.machine.id, ev.machine) }),
  "community:machine.status": (s, ev) =>
    patchIn(s, "machines", ev.machineId, { status: ev.status, lastSeenAt: ev.lastSeenAt }),
  "community:machine.removed": (s, ev) => {
    const machines = ev.machineId in s.machines ? omitKey(s.machines, ev.machineId) : s.machines
    const removedBotIds = new Set(
      Object.entries(s.bots)
        .filter(([, b]) => b.machineId === ev.machineId)
        .map(([id]) => id),
    )
    if (removedBotIds.size === 0) {
      return { state: machines === s.machines ? s : { ...s, machines }, refresh: "bots" }
    }
    const bots = Object.fromEntries(Object.entries(s.bots).filter(([id]) => !removedBotIds.has(id)))
    const onlineUserIds = s.presence.onlineUserIds.filter((id) => !removedBotIds.has(id))
    let byServerChanged = false
    const byServer: Record<string, readonly string[]> = {}
    for (const [sid, ids] of Object.entries(s.presence.byServer)) {
      const next = ids.filter((id) => !removedBotIds.has(id))
      if (next.length !== ids.length) byServerChanged = true
      byServer[sid] = next
    }
    const presence = onlineUserIds.length !== s.presence.onlineUserIds.length || byServerChanged
      ? { onlineUserIds, byServer }
      : s.presence
    return { state: { ...s, machines, bots, presence }, refresh: "bots" }
  },
  "community:bot.model_changed": (s, ev) => ({
    state: patchIn(s, "bots", ev.botId, { runtimeConfigRevision: ev.runtimeConfigRevision }),
    refresh: "bots",
  }),
  "community:unread.bump": (s, ev) => (ev.passive ? s : mergeUnread(s, ev.channelId, ev.serverId ?? null, 0)),
  "community:mention.create": (s, ev, seen) => {
    if (!ev.channelId || seen.has(ev.messageId)) return s
    seen.add(ev.messageId)
    return mergeUnread(s, ev.channelId, null, 1)
  },
  "community:read_state.advanced": (s, ev) => {
    const rev = s.attention?.readState?.revision
    return rev !== undefined && ev.revision <= rev ? { state: s } : { state: s, refresh: "attention" }
  },
}

export function applyStreamEvent(
  state: AlookStateSnapshot, rawEvent: AlookStreamMessage, seenMentions: Set<string>,
): { state: AlookStateSnapshot; refresh?: StateRefreshHint } {
  const ev = rawEvent as CommunityWsEvent
  if (REFRESH_HINTS[ev.type]) return { state, refresh: REFRESH_HINTS[ev.type] }
  const handler = HANDLERS[ev.type] as
    | ((s: AlookStateSnapshot, e: CommunityWsEvent, seen: Set<string>) => HandlerResult) | undefined
  if (!handler) return { state }
  const res = handler(state, ev, seenMentions)
  return "state" in res ? res : { state: res }
}

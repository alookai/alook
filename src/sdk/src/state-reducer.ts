import type {
  AccountAttentionSnapshot, CommunityChannelResource, CommunityMemberRelation,
  CommunityMessageResource, CommunityResourceProfile, CommunityRole, CommunitySelfProfileRead, CommunityWsEvent,
} from "@alook/shared"
import { isBotActivityActive } from "@alook/shared/bot-activity-presets"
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
const omitKeys = <T>(m: Dict<T>, removed: ReadonlySet<string>): Record<string, T> =>
  Object.fromEntries(Object.entries(m).filter(([key]) => !removed.has(key)))
const patchKey = <T>(m: Dict<T>, k: string, p: Partial<T>) => (m[k] ? { ...m, [k]: { ...m[k]!, ...p } } : null)
const mapDictEntries = <T>(m: Dict<T>, fn: (v: T, k: string) => T | null): Record<string, T> | null => {
  let next: Record<string, T> | null = null
  for (const [k, v] of Object.entries(m)) {
    const updated = fn(v, k)
    if (updated !== null) (next ??= { ...m })[k] = updated
  }
  return next
}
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
  const retainedPrev: CommunityMessageResource[] = []
  for (const m of prev?.messages ?? []) {
    if (older || (m.seq > page.latestSeq && !map.has(m.id))) {
      map.set(m.id, m)
      retainedPrev.push(m)
    }
  }
  const pageProfiles = byId(page.profiles)
  let profiles: Record<string, CommunityResourceProfile>
  if (older || !prev) {
    profiles = { ...(prev?.profiles ?? {}), ...pageProfiles }
  } else {
    profiles = { ...pageProfiles }
    const keepProfile = (id: string | undefined) => {
      if (id && !profiles[id] && prev.profiles[id]) profiles[id] = prev.profiles[id]!
    }
    for (const m of retainedPrev) {
      keepProfile(m.authorId)
      if (m.replyTo?.deleted !== true) keepProfile(m.replyTo?.authorId)
      for (const p of m.thread?.participants ?? []) keepProfile(p.id)
      if (m.approval) {
        keepProfile(m.approval.otherProfile?.id)
        keepProfile(m.approval.botProfile?.id)
        keepProfile(m.approval.waitingOnProfile?.id)
      }
    }
  }
  return {
    messages: [...map.values()].sort(bySeq), profiles,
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

const clearStaleBotActivityPatch = (bot: AlookStateBot): Partial<AlookStateBot> => (
  isBotActivityActive(bot.statusEmoji, bot.statusText)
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
      && (patch.statusText === undefined || patch.statusText === existing.statusText)
      && (patch.machineId === undefined || patch.machineId === existing.machineId))
  ) {
    return bots
  }
  return patchKey(bots, botId, patch) ?? bots
}

const isMemberBotLike = (m: AlookStateServerMember): boolean =>
  m.kind === "bot" || m.isBot === true || Boolean(m.ownerUserId) || Boolean(m.addRestrictedReason)

const isProfileBotLike = (p: CommunityResourceProfile): boolean =>
  p.kind === "bot" || Boolean(p.ownerUserId) || p.ownedByViewer === true || Boolean(p.botRuntime)

const maskMemberToHuman = (m: AlookStateServerMember): AlookStateServerMember => {
  const { isBot: _isBot, ownerUserId: _owner, addRestrictedReason: _restricted, ...rest } = m
  return { ...rest, kind: "human", statusEmoji: null, statusText: null }
}

const maskResourceProfileToHuman = (p: CommunityResourceProfile): CommunityResourceProfile => ({
  ...p,
  aboutMe: "",
  kind: "human",
  ownerUserId: null,
  ownerHandle: null,
  ownedByViewer: false,
  botRuntime: null,
  statusEmoji: null,
  statusText: null,
})

const patchResourceProfile = (
  p: CommunityResourceProfile,
  ev: Ev<"community:profile.update">,
  options: { preserveOwnBot: boolean; allowBotPromotion: boolean },
): CommunityResourceProfile => {
  const publicFields = { name: ev.name, discriminator: ev.discriminator, bannerColor: ev.bannerColor }
  if (ev.kind === "human") {
    if (options.preserveOwnBot) return { ...p, ...publicFields, aboutMe: ev.aboutMe }
    return isProfileBotLike(p)
      ? { ...maskResourceProfileToHuman(p), ...publicFields, aboutMe: ev.aboutMe }
      : { ...p, ...publicFields, aboutMe: ev.aboutMe, kind: "human" }
  }
  if (!options.allowBotPromotion && !isProfileBotLike(p)) {
    return { ...p, ...publicFields }
  }
  return { ...p, ...publicFields, aboutMe: ev.aboutMe, kind: "bot", ownerUserId: ev.ownerUserId }
}

const isOwnBotMember = (s: AlookStateSnapshot, m: AlookStateServerMember): boolean =>
  m.userId in s.bots || Boolean(s.me && m.ownerUserId === s.me.id)

const isOwnBotProfile = (s: AlookStateSnapshot, p: CommunityResourceProfile): boolean =>
  p.id in s.bots || p.ownedByViewer === true || Boolean(s.me && p.ownerUserId === s.me.id)

type SurfacePatchOptions = {
  member?: (m: AlookStateServerMember, serverId: string) => AlookStateServerMember | null
  profile?: (
    p: CommunityResourceProfile,
    ctx: { surface: "channel" | "dm" | "friend"; channelId?: string },
  ) => CommunityResourceProfile | null
}

const patchUserSurfaces = (
  s: AlookStateSnapshot,
  userId: string,
  opts: SurfacePatchOptions,
): AlookStateSnapshot => {
  const nextMembersByServer = opts.member
    ? mapDictEntries(s.membersByServer, (list, sid) => {
        let changed = false
        const next = list.map((m) => {
          if (m.userId !== userId) return m
          const updated = opts.member!(m, sid)
          if (!updated || updated === m) return m
          changed = true
          return updated
        })
        return changed ? next : null
      })
    : null
  const nextMessagesByChannel = opts.profile
    ? mapDictEntries(s.messagesByChannel, (ch, chId) => {
        const existing = ch.profiles[userId]
        if (!existing) return null
        const updated = opts.profile!(existing, { surface: "channel", channelId: chId })
        if (!updated || updated === existing) return null
        return { ...ch, profiles: setKey(ch.profiles, userId, updated) }
      })
    : null
  let dmsChanged = false
  const nextDms = opts.profile
    ? s.dms.map((dm) => {
        if ("kind" in dm) {
          let previewChanged = false
          const previews = dm.memberPreviews.map((p) => {
            if (p.id !== userId) return p
            const updated = opts.profile!(p, { surface: "dm", channelId: dm.id })
            if (!updated || updated === p) return p
            previewChanged = true
            return updated
          })
          if (!previewChanged) return dm
          dmsChanged = true
          return { ...dm, memberPreviews: previews }
        }
        if (dm.profile.id !== userId) return dm
        const updated = opts.profile!(dm.profile, { surface: "dm", channelId: dm.id })
        if (!updated || updated === dm.profile) return dm
        dmsChanged = true
        return { ...dm, profile: updated }
      })
    : s.dms
  const existingFriend = opts.profile ? s.friends.profiles[userId] : undefined
  const updatedFriend = existingFriend && opts.profile
    ? opts.profile(existingFriend, { surface: "friend" })
    : null
  const nextFriends = updatedFriend && updatedFriend !== existingFriend
    ? { ...s.friends, profiles: setKey(s.friends.profiles, userId, updatedFriend) }
    : null
  if (!nextMembersByServer && !nextMessagesByChannel && !dmsChanged && !nextFriends) return s
  return {
    ...s,
    ...(nextMembersByServer ? { membersByServer: nextMembersByServer } : {}),
    ...(nextMessagesByChannel ? { messagesByChannel: nextMessagesByChannel } : {}),
    ...(dmsChanged ? { dms: nextDms } : {}),
    ...(nextFriends ? { friends: nextFriends } : {}),
  }
}

export const maskNonServerBotsForUsers = (
  s: AlookStateSnapshot,
  userIds: Iterable<string>,
): AlookStateSnapshot => {
  let next = s
  for (const userId of userIds) {
    if (!userId || userId in next.bots || next.me?.id === userId) continue
    next = patchUserSurfaces(next, userId, {
      profile: (p, ctx) => {
        const isDmSurface = ctx.surface === "dm"
          || (ctx.surface === "channel" && resolveChannelServerId(next, ctx.channelId!) === null)
        if (!isDmSurface || isOwnBotProfile(next, p)) return null
        if (!isProfileBotLike(p) && !p.aboutMe && !p.statusEmoji && !p.statusText) return null
        return maskResourceProfileToHuman(p)
      },
    })
  }
  return next
}

const syncUserOnlineAndActivity = (
  s: AlookStateSnapshot,
  userId: string,
  online: boolean,
  clearActiveStatus: boolean,
): AlookStateSnapshot => {
  const nextStatus = online ? "online" : "offline"
  return patchUserSurfaces(s, userId, {
    member: (m) => {
      const clearActivity = clearActiveStatus && isBotActivityActive(m.statusEmoji, m.statusText)
      if (m.status === nextStatus && !clearActivity) return null
      return {
        ...m,
        status: nextStatus,
        ...(clearActivity ? { statusEmoji: null, statusText: null } : {}),
      }
    },
    profile: clearActiveStatus
      ? (p) => (isBotActivityActive(p.statusEmoji, p.statusText)
          ? { ...p, statusEmoji: null, statusText: null }
          : null)
      : undefined,
  })
}

const resolveChannelServerId = (s: AlookStateSnapshot, chId: string): string | null | undefined => {
  if (chId in s.channels) return s.channels[chId]!.serverId
  if (s.dms.some((d) => d.id === chId)) return null
  for (const [parentId, loaded] of Object.entries(s.messagesByChannel)) {
    if (parentId === chId || !loaded.messages.some((m) => m.thread?.id === chId)) continue
    if (parentId in s.channels) return s.channels[parentId]!.serverId
    if (s.dms.some((d) => d.id === parentId)) return null
  }
  return undefined
}

const updatePresenceForUser = (
  s: AlookStateSnapshot,
  presence: AlookStateSnapshot["presence"],
  userId: string,
  online: boolean,
): AlookStateSnapshot["presence"] => {
  const onlineUserIds = toggle(presence.onlineUserIds, userId, online)
  const byServer = { ...presence.byServer }
  let changed = !same(presence.onlineUserIds, onlineUserIds)
  for (const sid of Object.keys(s.servers)) {
    const prev = byServer[sid] ?? []
    const rel = (!online && prev.includes(userId))
      || (s.membersByServer[sid]?.some((m) => m.userId === userId) ?? userId === s.me?.id)
    const next = rel ? toggle(prev, userId, online) : prev
    if (rel && !same(prev, next)) {
      byServer[sid] = next
      changed = true
    }
  }
  return changed ? { onlineUserIds, byServer } : presence
}

const removePresenceForUsers = (
  presence: AlookStateSnapshot["presence"],
  removedIds: ReadonlySet<string>,
): AlookStateSnapshot["presence"] => {
  const onlineUserIds = presence.onlineUserIds.filter((id) => !removedIds.has(id))
  let byServerChanged = false
  const byServer: Record<string, readonly string[]> = {}
  for (const [sid, ids] of Object.entries(presence.byServer)) {
    const next = ids.filter((id) => !removedIds.has(id))
    if (next.length !== ids.length) byServerChanged = true
    byServer[sid] = next
  }
  return onlineUserIds.length !== presence.onlineUserIds.length || byServerChanged
    ? { onlineUserIds, byServer }
    : presence
}

const applyBotRuntimeEntries = (
  s: AlookStateSnapshot,
  entries: readonly Ev<"community:bot.runtime_update">["bots"][number][],
  options: { snapshot?: boolean; removedBotIds?: readonly string[] } = {},
): HandlerResult => {
  const removedSet = new Set(options.removedBotIds ?? [])
  let bots: Dict<AlookStateBot> = s.bots
  let presence = s.presence
  let needsRefresh = false
  const surfaceUpdates = new Map<string, { online: boolean; clearActivity: boolean }>()
  if (removedSet.size > 0) {
    needsRefresh = true
    for (const botId of removedSet) {
      surfaceUpdates.set(botId, { online: false, clearActivity: true })
      const existing = bots[botId]
      if (!existing) continue
      bots = patchBotIfChanged(bots, botId, {
        presence: "offline",
        ...clearStaleBotActivityPatch(existing),
      })
    }
    presence = removePresenceForUsers(presence, removedSet)
  }
  const seenIds = new Set<string>()
  for (const entry of entries) {
    seenIds.add(entry.botId)
    const online = entry.online && entry.state !== "offline"
    const suppressActivity = !online
      || (entry.state === "idle" && !entry.clones.some((c) => c.status === "working"))
    surfaceUpdates.set(entry.botId, { online, clearActivity: suppressActivity })
    const existing = bots[entry.botId]
    if (!existing) {
      needsRefresh = true
    } else {
      bots = patchBotIfChanged(bots, entry.botId, {
        presence: online ? "online" : "offline",
        ...(entry.machineId !== existing.machineId ? { machineId: entry.machineId } : {}),
        ...(suppressActivity ? clearStaleBotActivityPatch(existing) : {}),
      })
    }
    presence = updatePresenceForUser(s, presence, entry.botId, online)
  }
  if (options.snapshot) {
    for (const [botId, existing] of Object.entries(bots)) {
      if (seenIds.has(botId)) continue
      surfaceUpdates.set(botId, { online: false, clearActivity: true })
      bots = patchBotIfChanged(bots, botId, {
        presence: "offline",
        ...clearStaleBotActivityPatch(existing),
      })
      presence = updatePresenceForUser(s, presence, botId, false)
    }
  }
  let nextState = bots !== s.bots || presence !== s.presence ? { ...s, bots, presence } : s
  for (const [botId, upd] of surfaceUpdates) {
    nextState = syncUserOnlineAndActivity(nextState, botId, upd.online, upd.clearActivity)
  }
  return needsRefresh ? { state: nextState, refresh: "bots" } : nextState
}

const REFRESH_HINTS: Partial<Record<CommunityWsEvent["type"], StateRefreshHint>> = {
  "community:inbox.changed": "inbox", "community:server_rail.changed": "servers",
  "community:channel.reorder": "servers", "community:category.create": "servers",
  "community:category.update": "servers", "community:category.delete": "servers",
  "community:category.reorder": "servers", "community:schedule.changed": "schedules",
  "community:friend.request": "friends", "community:friend.accept": "friends",
  "community:friend.reject": "friends",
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
  "community:member.leave": (s, ev) => {
    if (ev.userId === s.me?.id) return evictServer(s, ev.serverId)
    const next = setList(s, "membersByServer", ev.serverId, (l) => removeBy(l, (m) => m.userId === ev.userId))
    const prevPres = next.presence.byServer[ev.serverId]
    if (!prevPres || !prevPres.includes(ev.userId)) return next
    return {
      ...next,
      presence: {
        ...next.presence,
        byServer: setKey(next.presence.byServer, ev.serverId, prevPres.filter((id) => id !== ev.userId)),
      },
    }
  },
  "community:friend.remove": (s, ev) => {
    const targetUserId = s.friends.accepted.find((f) => f.id === ev.friendshipId)?.userId
      ?? s.friends.pending.find((f) => f.id === ev.friendshipId)?.userId
    const accepted = removeBy(s.friends.accepted, (f) => f.id === ev.friendshipId)
    const pending = removeBy(s.friends.pending, (f) => f.id === ev.friendshipId)
    let next = accepted || pending
      ? {
          ...s,
          friends: {
            ...s.friends,
            accepted: accepted ?? s.friends.accepted,
            pending: pending ?? s.friends.pending,
          },
        }
      : s
    if (targetUserId) next = maskNonServerBotsForUsers(next, [targetUserId])
    return { state: next, refresh: "friends" }
  },
  "community:friend.block": (s, ev) => {
    const accepted = removeBy(s.friends.accepted, (f) => f.userId === ev.userId)
    const pending = removeBy(s.friends.pending, (f) => f.userId === ev.userId)
    let next = accepted || pending
      ? {
          ...s,
          friends: {
            ...s.friends,
            accepted: accepted ?? s.friends.accepted,
            pending: pending ?? s.friends.pending,
          },
        }
      : s
    next = maskNonServerBotsForUsers(next, [ev.userId])
    return { state: next, refresh: "friends" }
  },
  "community:member.update": (s, ev) => {
    if (Object.keys(ev.changes).length === 0 && ev.userId) {
      const uid = ev.userId
      const nextMembers = setList(s, "membersByServer", ev.serverId, (l) =>
        replaceBy(
          l,
          (m) => m.userId === uid && (isMemberBotLike(m) || m.statusEmoji !== null || m.statusText !== null),
          maskMemberToHuman,
        ))
      const nextMessagesByChannel = mapDictEntries(s.messagesByChannel, (ch, chId) => {
        const knownServerId = resolveChannelServerId(s, chId)
        if (knownServerId !== undefined && knownServerId !== ev.serverId) return null
        const existing = ch.profiles[uid]
        if (
          !existing
          || (!isProfileBotLike(existing) && !existing.aboutMe && !existing.statusEmoji && !existing.statusText)
        ) {
          return null
        }
        return { ...ch, profiles: setKey(ch.profiles, uid, maskResourceProfileToHuman(existing)) }
      })
      return nextMessagesByChannel ? { ...nextMembers, messagesByChannel: nextMessagesByChannel } : nextMembers
    }
    const role = toRole(ev.changes.role)
    return !role ? s : setList(s, "membersByServer", ev.serverId, (l) =>
      replaceBy(l, (m) => m.id === ev.memberId || (ev.userId !== undefined && m.userId === ev.userId), (m) => ({
        ...m, role,
      })))
  },
  "community:presence.update": (s, ev) => {
    const presence = updatePresenceForUser(s, s.presence, ev.userId, ev.online)
    const prevBot = s.bots[ev.userId]
    const bots = prevBot
      ? patchBotIfChanged(s.bots, ev.userId, {
          presence: ev.online ? "online" : "offline",
          ...(!ev.online ? clearStaleBotActivityPatch(prevBot) : {}),
        })
      : s.bots
    const base = presence !== s.presence || bots !== s.bots ? { ...s, bots, presence } : s
    return syncUserOnlineAndActivity(base, ev.userId, ev.online, !ev.online)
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
      ...(ev.serverId ? (s.membersByServer[ev.serverId]?.map((m) => m.userId) ?? []) : []),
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
    let next: AlookStateSnapshot = { ...s, bots, presence: { onlineUserIds: [...online], byServer } }
    const isDirectScope = ev.scope === "direct" && !ev.serverId
    for (const uid of covered) {
      const isOnline = onlineInSnapshot.has(uid)
      const hasPresenceAuthority = scopeSet.has(uid) || isOnline
      const statusEntry = statusById?.get(uid)
      next = patchUserSurfaces(next, uid, {
        member: (m, sid) => {
          const inServerScope = ev.serverId === sid
          const nextStatus = inServerScope || hasPresenceAuthority
            ? (isOnline ? "online" : "offline")
            : m.status
          const canShowBot = isOwnBotMember(next, m) || isMemberBotLike(m)
          let statusEmoji = m.statusEmoji
          let statusText = m.statusText
          if (statusEntry) {
            if (canShowBot) {
              statusEmoji = statusEntry.statusEmoji
              statusText = statusEntry.statusText
            }
          } else if (
            isBotActivityActive(m.statusEmoji, m.statusText)
            && ((!isOnline && (inServerScope || hasPresenceAuthority))
              || (statusById !== null && (inServerScope || (!ev.serverId && !isDirectScope))))
          ) {
            statusEmoji = null
            statusText = null
          }
          if (m.status === nextStatus && m.statusEmoji === statusEmoji && m.statusText === statusText) return null
          return { ...m, status: nextStatus, statusEmoji, statusText }
        },
        profile: (p, ctx) => {
          const canShowBot = isOwnBotProfile(next, p) || isProfileBotLike(p)
          const inProfileScope = ev.serverId
            ? ctx.surface === "channel" && resolveChannelServerId(next, ctx.channelId!) === ev.serverId
            : isDirectScope
              ? ctx.surface === "dm"
                || ctx.surface === "friend"
                || (ctx.surface === "channel" && resolveChannelServerId(next, ctx.channelId!) === null)
              : true
          let statusEmoji = p.statusEmoji
          let statusText = p.statusText
          if (statusEntry) {
            if (canShowBot) {
              statusEmoji = statusEntry.statusEmoji
              statusText = statusEntry.statusText
            }
          } else if (
            isBotActivityActive(p.statusEmoji, p.statusText)
            && ((!isOnline && (hasPresenceAuthority || inProfileScope))
              || (statusById !== null && inProfileScope))
          ) {
            statusEmoji = null
            statusText = null
          }
          if (p.statusEmoji === statusEmoji && p.statusText === statusText) return null
          return { ...p, statusEmoji, statusText }
        },
      })
    }
    return next
  },
  "community:status.update": (s, ev) => {
    const p = { statusEmoji: ev.statusEmoji, statusText: ev.statusText }
    const base = patchUser(s, ev.userId, p, p)
    const hasNonNullStatus = ev.statusEmoji !== null || ev.statusText !== null
    const blockedByHideMyBots = (ev.isBot === true && hasNonNullStatus)
      || isBotActivityActive(ev.statusEmoji, ev.statusText)
    return patchUserSurfaces(base, ev.userId, {
      member: (m) => {
        if (blockedByHideMyBots && !isOwnBotMember(base, m) && !isMemberBotLike(m)) return null
        if (m.statusEmoji === ev.statusEmoji && m.statusText === ev.statusText) return null
        return { ...m, ...p }
      },
      profile: (prof) => {
        if (blockedByHideMyBots && !isOwnBotProfile(base, prof) && !isProfileBotLike(prof)) return null
        if (prof.statusEmoji === ev.statusEmoji && prof.statusText === ev.statusText) return null
        return { ...prof, ...p }
      },
    })
  },
  "community:identity.update": (s, ev) => {
    const base = patchUser(
      s, ev.userId, { avatar: ev.avatar, avatarVersion: ev.avatarVersion },
      { image: ev.avatar, avatarVersion: ev.avatarVersion },
    )
    const patchAvatar = <T extends { avatar: string | null; avatarVersion: number }>(item: T): T | null =>
      item.avatar === ev.avatar && item.avatarVersion === ev.avatarVersion
        ? null
        : { ...item, avatar: ev.avatar, avatarVersion: ev.avatarVersion }
    return patchUserSurfaces(base, ev.userId, { member: patchAvatar, profile: patchAvatar })
  },
  "community:profile.update": (s, ev) => {
    const isOwnBot = ev.userId in s.bots || Boolean(s.me && ev.ownerUserId === s.me.id)
    const isAcceptedFriend = s.friends.accepted.some((f) => f.userId === ev.userId)
    const patchProfile = (p: CommunityResourceProfile, allowBotPromotion: boolean) =>
      patchResourceProfile(p, ev, { preserveOwnBot: isOwnBot || isOwnBotProfile(s, p), allowBotPromotion })
    const base = patchUser(
      s, ev.userId,
      { name: ev.name, discriminator: ev.discriminator, aboutMe: ev.aboutMe, bannerColor: ev.bannerColor },
      { name: ev.name, discriminator: ev.discriminator },
    )
    return patchUserSurfaces(base, ev.userId, {
      member: (m) => {
        if (ev.kind === "human") {
          if (isOwnBot || isOwnBotMember(base, m)) return { ...m, name: ev.name, discriminator: ev.discriminator }
          return isMemberBotLike(m)
            ? { ...maskMemberToHuman(m), name: ev.name, discriminator: ev.discriminator }
            : { ...m, name: ev.name, discriminator: ev.discriminator, kind: "human" }
        }
        if (!isOwnBot && !isMemberBotLike(m)) {
          return { ...m, name: ev.name, discriminator: ev.discriminator }
        }
        return {
          ...m,
          name: ev.name,
          discriminator: ev.discriminator,
          kind: "bot",
          ...(s.me && ev.ownerUserId === s.me.id ? { isBot: true as const, ownerUserId: ev.ownerUserId } : {}),
        }
      },
      profile: (p, ctx) => {
        if (ctx.surface === "channel") {
          const isDmSurface = resolveChannelServerId(base, ctx.channelId!) === null
          return patchProfile(p, isOwnBot || (isDmSurface && isAcceptedFriend))
        }
        return patchProfile(p, isOwnBot || isAcceptedFriend)
      },
    })
  },
  "community:machine.created": (s, ev) => {
    const existing = s.machines[ev.machine.id]
    const keepLive = existing !== undefined
      && ev.machine.status === "offline"
      && existing.lastSeenAt !== null
      && (ev.machine.lastSeenAt === null
        || (existing.status === "online" && existing.lastSeenAt >= ev.machine.lastSeenAt)
        || existing.lastSeenAt > ev.machine.lastSeenAt)
    const machine = keepLive
      ? {
          ...ev.machine,
          status: existing.status,
          lastSeenAt: existing.lastSeenAt,
          ...(existing.availableRuntimes.length && !ev.machine.availableRuntimes.length
            ? { availableRuntimes: existing.availableRuntimes }
            : {}),
        }
      : ev.machine
    return { ...s, machines: setKey(s.machines, ev.machine.id, machine) }
  },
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
    const bots = omitKeys(s.bots, removedBotIds)
    const presence = removePresenceForUsers(s.presence, removedBotIds)
    return { state: { ...s, machines, bots, presence }, refresh: "bots" }
  },
  "community:bot.runtime_snapshot": (s, ev) => applyBotRuntimeEntries(s, ev.bots, { snapshot: true }),
  "community:bot.runtime_update": (s, ev) => applyBotRuntimeEntries(s, ev.bots, { removedBotIds: ev.removedBotIds }),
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

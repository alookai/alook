import type {
  AccountAttentionSnapshot, CommunityAcceptedFriendsRead, CommunityBlockedFriendsRead, CommunityBotsProfileRead,
  CommunityCategoryResource, CommunityChannelResource, CommunityDmConversationItem, CommunityDmsRead,
  CommunityMachineSummary, CommunityMemberRelation, CommunityMessageResource, CommunityPendingFriendsRead,
  CommunityResourceProfile, CommunitySelfProfileRead, CommunityServerMembersRead, ScheduleListResponse,
} from "@alook/shared"
import { isCommunityBrowserEventBatchCandidate, isCommunityEventCandidate } from "@alook/shared/community-contract"
import type { AlookBotsDomain } from "./domains/bots"
import type { AlookChannelsDomain, ChannelMembersListQuery } from "./domains/channels"
import type { AlookFriendsDomain } from "./domains/friends"
import type { AlookMachinesDomain } from "./domains/machines"
import type { AlookMeDomain } from "./domains/me"
import type { AlookMessagesDomain, MessagesListQuery } from "./domains/messages"
import type { AlookScheduleDomain } from "./domains/schedule"
import type { AlookServerRecord, AlookServersDomain, ServerMembersListQuery } from "./domains/servers"
import { isAbortError } from "./errors"
import {
  applyAttentionSnapshot, applyStreamEvent, byId, collectDirectBotProfilesFromDms, createEmptyStateSnapshot,
  filterKeys, maskNonServerBotsOutsideAccepted, maskPreservedServerBotSurfaces, mergeMessagesPage, sortChIds,
  unmaskDirectBotsFromProfiles, type StateRefreshHint,
} from "./state-reducer"
import { isProfileBotLike } from "./state-reducer-surfaces"
import type { AlookClientStreamOptions, AlookStream, AlookStreamMessage, AlookStreamPhase } from "./stream"
import { isPromiseLike } from "./stream-frame"

export type AlookStateServer = AlookServerRecord
export type AlookStateServerMember = CommunityServerMembersRead["members"][number]
export type AlookStateBot = CommunityBotsProfileRead["bots"][number] & {
  readonly runtimeConfigRevision?: number
  readonly machineId?: string
}
export type AlookStateScheduleOption = boolean | { from: string; to: string }
export type AlookStateListener = (snapshot: AlookStateSnapshot) => void | Promise<void>
export type AlookStateErrorContext = {
  phase: "hydrate" | "reconcile" | "refresh" | "loadChannel" | "loadMembers" | "loadChannelMembers" | "subscriber"
  targetId?: string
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
export type AlookStateFriends = {
  readonly accepted: readonly CommunityAcceptedFriendsRead["friends"][number][]
  readonly pending: readonly CommunityPendingFriendsRead["pending"][number][]
  readonly blocked: readonly CommunityBlockedFriendsRead["blocked"][number][]
  readonly profiles: Readonly<Record<string, CommunityResourceProfile>>
}
export type AlookStateChannelMessages = {
  readonly messages: readonly CommunityMessageResource[]
  readonly profiles: Readonly<Record<string, CommunityResourceProfile>>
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
  readonly onlineUserIds: readonly string[]
  readonly byServer: Readonly<Record<string, readonly string[]>>
}
export type AlookStateSnapshot = {
  readonly phase: AlookStreamPhase
  readonly hydrated: boolean
  readonly hydratedAt: number | null
  readonly me: CommunitySelfProfileRead | null
  readonly servers: Readonly<Record<string, AlookStateServer>>
  readonly channels: Readonly<Record<string, CommunityChannelResource>>
  readonly channelsByServer: Readonly<Record<string, readonly string[]>>
  readonly categoriesByServer: Readonly<Record<string, readonly CommunityCategoryResource[]>>
  readonly dms: readonly CommunityDmConversationItem[]
  readonly friends: AlookStateFriends
  readonly machines: Readonly<Record<string, CommunityMachineSummary>>
  readonly bots: Readonly<Record<string, AlookStateBot>>
  readonly schedules: ScheduleListResponse | null
  readonly attention: AccountAttentionSnapshot | null
  readonly unreadByChannel: Readonly<Record<string, AlookStateUnreadEntry>>
  readonly marks: readonly AlookStateMarkItem[]
  readonly presence: AlookStatePresence
  readonly messagesByChannel: Readonly<Record<string, AlookStateChannelMessages>>
  readonly membersByServer: Readonly<Record<string, readonly AlookStateServerMember[]>>
  readonly membersByChannel: Readonly<Record<string, readonly CommunityMemberRelation[]>>
}
export type AlookStateClient = {
  me: AlookMeDomain
  servers: AlookServersDomain
  channels: AlookChannelsDomain
  messages: AlookMessagesDomain
  friends: AlookFriendsDomain
  machines: AlookMachinesDomain
  bots: AlookBotsDomain
  schedule: AlookScheduleDomain
  createStream(options?: AlookClientStreamOptions): AlookStream
}
export type AlookStateOptions = {
  stream?: AlookClientStreamOptions
  onError?: (error: unknown, context: AlookStateErrorContext) => void
  includeSchedules?: AlookStateScheduleOption
  includePresence?: boolean
  includeMarks?: boolean
  includeFriends?: boolean
  includeCategories?: boolean
  includeBots?: boolean
  includeMachines?: boolean
}
export type AlookState = {
  start(): Promise<AlookStateSnapshot>
  close(): void
  hydrate(): Promise<AlookStateSnapshot>
  reconcile(): Promise<AlookStateSnapshot>
  loadChannel(channelId: string, query?: Omit<MessagesListQuery, "entry">): Promise<AlookStateChannelMessages | null>
  loadMembers(serverId: string, params?: ServerMembersListQuery): Promise<readonly AlookStateServerMember[] | null>
  loadChannelMembers(
    channelId: string, query?: ChannelMembersListQuery,
  ): Promise<readonly CommunityMemberRelation[] | null>
  getSnapshot(): AlookStateSnapshot
  subscribe(listener: AlookStateListener): () => void
  readonly stream: AlookStream
}

type MarksWire = { marked: Array<Omit<AlookStateMarkItem, "messageId"> & { m: { id: string } }>; stale?: boolean }
type AttentionWire = AccountAttentionSnapshot & { stale?: boolean }
const DAY_MS = 86_400_000
const BOT_REFRESH_REPLAY_TYPES = new Set<string>([
  "community:presence.update",
  "community:presence.snapshot",
  "community:status.update",
  "community:identity.update",
  "community:profile.update",
  "community:bot.runtime_snapshot",
  "community:bot.runtime_update",
  "community:bot.model_changed",
  "community:machine.removed",
])
const opt = <T>(on: boolean, fn: () => Promise<T>) => (on ? fn() : Promise.resolve(undefined))
const scheduleWindow = (o: AlookStateScheduleOption) => !o ? null : typeof o === "object"
  ? { from: o.from, to: o.to }
  : { from: new Date(Date.now() - DAY_MS).toISOString(), to: new Date(Date.now() + 30 * DAY_MS).toISOString() }

const unblockedAcceptedIds = (friends: AlookStateFriends): Set<string> => {
  const blocked = new Set(friends.blocked.map((b) => b.userId))
  return new Set(friends.accepted.filter((f) => !blocked.has(f.userId)).map((f) => f.userId))
}

export function createAlookState(client: AlookStateClient, options: AlookStateOptions = {}): AlookState {
  const {
    onError, includeSchedules = true, includePresence = true, includeMarks = true,
    includeFriends = true, includeCategories = true, includeBots = true, includeMachines = true,
  } = options
  let snapshot = createEmptyStateSnapshot()
  let lifecycle: "idle" | "running" | "closed" = "idle"
  let hasClosed = false
  let gen = 0
  let hydrateSeq = 0
  let hydratingSeq: number | null = null
  let startPromise: Promise<AlookStateSnapshot> | null = null
  let activeAbort: AbortController | null = null
  const listeners = new Set<AlookStateListener>()
  const pendingRefreshes = new Set<StateRefreshHint>()
  const dirtyRefreshes = new Set<StateRefreshHint>()
  const loadSeqByKey = new Map<string, number>()
  const seenMentions = new Set<string>()
  const bufferedEvents: AlookStreamMessage[] = []
  const inFlightBotRefreshes = new Set<AlookStreamMessage[]>()

  const isClosed = () => lifecycle === "closed"
  const ensureSignal = () =>
    (!activeAbort || activeAbort.signal.aborted ? (activeAbort = new AbortController()) : activeAbort).signal
  const isStale = (g: number, seq?: number) => isClosed() || g !== gen || (seq !== undefined && seq < hydrateSeq)
  const reportErr = (err: unknown, ctx: AlookStateErrorContext) => {
    if (!isClosed() && !isAbortError(err)) onError?.(err, ctx)
  }
  const setSnapshot = (nextSnap: AlookStateSnapshot) => {
    if (nextSnap === snapshot) return
    snapshot = nextSnap
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue
      try {
        const res: unknown = listener(nextSnap)
        if (isPromiseLike(res)) void Promise.resolve(res).catch((err) => onError?.(err, { phase: "subscriber" }))
      } catch (err) {
        onError?.(err, { phase: "subscriber" })
      }
    }
  }
  const commit = (g: number, nextSnap: AlookStateSnapshot, seq?: number) => {
    if (!isStale(g, seq)) setSnapshot(nextSnap)
  }

  const fetchFriends = async (signal: AbortSignal, prev: AlookStateFriends) => {
    const [acc, pen, blk, presence] = await Promise.all([
      client.friends.list<CommunityAcceptedFriendsRead>("accepted", undefined, { signal }),
      client.friends.list<CommunityPendingFriendsRead>("pending", undefined, { signal }),
      client.friends.list<CommunityBlockedFriendsRead>("blocked", undefined, { signal }),
      opt(includePresence, () => client.friends.getPresence({ signal })),
    ])
    const accepted = acc.stale ? prev.accepted : acc.friends
    const pending = pen.stale ? prev.pending : pen.pending
    const blocked = blk.stale ? prev.blocked : blk.blocked
    const activeUserIds = new Set<string>([
      ...accepted.map((f) => f.userId),
      ...pending.map((p) => p.userId),
      ...blocked.map((b) => b.userId),
    ])
    const profiles: Record<string, CommunityResourceProfile> = {}
    for (const uid of activeUserIds) if (prev.profiles[uid]) profiles[uid] = prev.profiles[uid]!
    for (const r of [acc, pen, blk]) {
      if ("resources" in r) {
        for (const p of r.resources.profiles) {
          if (activeUserIds.has(p.id)) profiles[p.id] = p
        }
      }
    }
    return {
      presence,
      friends: { accepted, pending, blocked, profiles },
    }
  }

  const runRefresh = async (hint: StateRefreshHint, g: number, signal: AbortSignal) => {
    const startHydrateSeq = hydrateSeq
    if (hint === "servers") return void (await hydrate())
    if (hint === "dms") {
      const dms = await client.me.getDms<CommunityDmsRead>({ signal })
      if (isStale(g, startHydrateSeq)) return
      const channels = { ...snapshot.channels, ...Object.fromEntries(dms.conversations.map((d) => [d.id, d.channel])) }
      let nextSnap: AlookStateSnapshot = { ...snapshot, dms: dms.conversations, channels }
      if (!includeFriends) {
        const dmBotProfiles = collectDirectBotProfilesFromDms(dms.conversations)
        nextSnap = maskNonServerBotsOutsideAccepted(nextSnap, new Set(dmBotProfiles.keys()))
        nextSnap = unmaskDirectBotsFromProfiles(nextSnap, dmBotProfiles)
      }
      return commit(g, nextSnap, startHydrateSeq)
    }
    if (hint === "bots") {
      if (!includeBots) return
      const inFlight: AlookStreamMessage[] = []
      inFlightBotRefreshes.add(inFlight)
      try {
        const res = await client.bots.list<{ bots: AlookStateBot[] }>({ signal })
        if (isStale(g, startHydrateSeq)) return
        let nextSnap: AlookStateSnapshot = { ...snapshot, bots: byId(res.bots) }
        for (const ev of inFlight) nextSnap = applyStreamEvent(nextSnap, ev, seenMentions).state
        return commit(g, { ...snapshot, bots: nextSnap.bots }, startHydrateSeq)
      } finally {
        inFlightBotRefreshes.delete(inFlight)
      }
    }
    if (hint === "schedules") {
      const win = scheduleWindow(includeSchedules)
      if (!win) return
      const schedules = await client.schedule.listEvents(win, { signal })
      return commit(g, { ...snapshot, schedules }, startHydrateSeq)
    }
    if (hint === "friends") {
      if (!includeFriends) return
      const { friends, presence } = await fetchFriends(signal, snapshot.friends)
      if (isStale(g, startHydrateSeq)) return
      let nextPres = snapshot.presence
      if (presence && !presence.stale) {
        const online = new Set(snapshot.presence.onlineUserIds)
        for (const uid of presence.offline) online.delete(uid)
        for (const uid of presence.online) online.add(uid)
        nextPres = { ...snapshot.presence, onlineUserIds: [...online] }
      }
      const nextAccepted = unblockedAcceptedIds(friends)
      let nextSnap = maskNonServerBotsOutsideAccepted(
        { ...snapshot, friends, presence: nextPres },
        nextAccepted,
      )
      const acceptedBotProfiles = new Map<string, CommunityResourceProfile>()
      for (const uid of nextAccepted) {
        const prof = friends.profiles[uid]
        if (prof && isProfileBotLike(prof)) acceptedBotProfiles.set(uid, prof)
      }
      nextSnap = unmaskDirectBotsFromProfiles(nextSnap, acceptedBotProfiles)
      return commit(g, nextSnap, startHydrateSeq)
    }
    if (hint === "marks") {
      if (!includeMarks) return
      const marks = await client.me.getMarks<MarksWire>({ signal })
      if (isStale(g, startHydrateSeq)) return
      return setSnapshot(applyAttentionSnapshot(snapshot, null, marks, seenMentions))
    }
    const [att, marks] = await Promise.all([
      client.me.getAttention<AttentionWire>({ includeReadState: true }, { signal }),
      opt(hint === "inbox" && includeMarks, () => client.me.getMarks<MarksWire>({ signal })),
    ])
    if (isStale(g, startHydrateSeq)) return
    setSnapshot(applyAttentionSnapshot(snapshot, att, marks, seenMentions))
  }

  const scheduleRefresh = (hint: StateRefreshHint) => {
    if (isClosed()) return
    if (pendingRefreshes.has(hint)) return void dirtyRefreshes.add(hint)
    const g = gen
    pendingRefreshes.add(hint)
    void runRefresh(hint, g, ensureSignal())
      .catch((err) => reportErr(err, { phase: "refresh", targetId: hint }))
      .finally(() => {
        if (g !== gen) return
        pendingRefreshes.delete(hint)
        if (!isClosed() && dirtyRefreshes.delete(hint)) scheduleRefresh(hint)
      })
  }

  const applyEvents = (base: AlookStateSnapshot, events: readonly AlookStreamMessage[]) => {
    let cur = base
    const hints = new Set<StateRefreshHint>()
    for (const ev of events) {
      if (inFlightBotRefreshes.size > 0 && BOT_REFRESH_REPLAY_TYPES.has(ev.type)) {
        for (const buf of inFlightBotRefreshes) buf.push(ev)
      }
      const res = applyStreamEvent(cur, ev, seenMentions)
      cur = res.state
      if (res.refresh) hints.add(res.refresh)
      if (res.refresh === "dms" && ev.type === "community:friend.remove" && includeFriends) hints.add("friends")
    }
    setSnapshot(cur)
    for (const hint of hints) scheduleRefresh(hint)
  }

  const handleFrame = (frame: AlookStreamMessage) => {
    if (isClosed()) return
    const events: AlookStreamMessage[] = isCommunityBrowserEventBatchCandidate(frame) && Array.isArray(frame.events)
      ? frame.events.filter(isCommunityEventCandidate)
      : isCommunityEventCandidate(frame) ? [frame] : []
    if (!events.length) return
    if (hydratingSeq !== null) {
      bufferedEvents.push(...events)
      return
    }
    applyEvents(snapshot, events)
  }

  const stream = client.createStream({
    ...options.stream,
    onPhaseChange: (phase) => {
      if (!isClosed() && snapshot.phase !== phase) setSnapshot({ ...snapshot, phase })
      options.stream?.onPhaseChange?.(phase)
    },
    onReconnect: (info) => {
      void reconcile().catch((err) => reportErr(err, { phase: "reconcile" }))
      options.stream?.onReconnect?.(info)
    },
  })
  let unsubStream: (() => void) | null = stream.onAny(handleFrame)

  async function hydrate(failClosedPreserved = false): Promise<AlookStateSnapshot> {
    if (isClosed()) return snapshot
    const g = gen
    const seq = ++hydrateSeq
    const signal = ensureSignal()
    const win = scheduleWindow(includeSchedules)
    const bufStart = bufferedEvents.length
    let committed = false
    hydratingSeq = seq
    try {
      const [me, srvs, dms, att, marks, friendsRes, machs, bots, schedules] = await Promise.all([
        client.me.getProfile({ signal }),
        client.servers.list<{ servers: AlookStateServer[] }>({ signal }),
        client.me.getDms<CommunityDmsRead>({ signal }),
        client.me.getAttention<AttentionWire>({ includeReadState: true }, { signal }),
        opt(includeMarks, () => client.me.getMarks<MarksWire>({ signal })),
        opt(includeFriends, () => fetchFriends(signal, snapshot.friends)),
        opt(includeMachines, () => client.machines.list<{ machines: CommunityMachineSummary[] }>("list", { signal })),
        opt(includeBots, () => client.bots.list<{ bots: AlookStateBot[] }>({ signal })),
        opt(Boolean(win), () => client.schedule.listEvents(win!, { signal })),
      ])
      if (isStale(g, seq)) return snapshot

      const settled = await Promise.allSettled(srvs.servers.map(async (srv) => {
        const [chRes, catRes, pres] = await Promise.all([
          client.servers.listChannels<{ channels: CommunityChannelResource[] }>(srv.id, undefined, { signal }),
          opt(includeCategories, () =>
            client.servers.listCategories<{ categories: CommunityCategoryResource[] }>(srv.id, { signal })),
          opt(includePresence, () => client.servers.getPresence(srv.id, { signal })),
        ])
        return { srv, chs: chRes.channels, cats: catRes?.categories, pres }
      }))
      if (isStale(g, seq)) return snapshot

      const servers: Record<string, AlookStateServer> = {}
      const channels = Object.fromEntries(dms.conversations.map((d) => [d.id, d.channel]))
      const channelsByServer: Record<string, string[]> = {}
      const categoriesByServer: Record<string, CommunityCategoryResource[]> = {}
      const byServer: Record<string, string[]> = {}
      const nextFriends = friendsRes ? friendsRes.friends : snapshot.friends
      const nextBots = bots ? byId(bots.bots) : snapshot.bots
      const acceptedIds = unblockedAcceptedIds(nextFriends)
      const friendOrOwnBotIds = new Set<string>([
        ...acceptedIds,
        ...Object.keys(nextBots),
      ])
      const friendOnline = friendsRes?.presence
        ? friendsRes.presence.stale
          ? snapshot.presence.onlineUserIds.filter((uid) => friendOrOwnBotIds.has(uid))
          : friendsRes.presence.online
        : []
      const online = new Set<string>(friendOnline)
      settled.forEach((res, i) => {
        if (res.status === "rejected") return reportErr(res.reason, { phase: "hydrate", targetId: srvs.servers[i]!.id })
        const { srv, chs, cats, pres } = res.value
        servers[srv.id] = srv
        for (const ch of chs) channels[ch.id] = ch
        channelsByServer[srv.id] = sortChIds(chs.map((c) => c.id), channels)
        if (cats) categoriesByServer[srv.id] = cats
        if (pres) {
          const ids = pres.stale ? [...(snapshot.presence.byServer[srv.id] ?? [])] : [...new Set(pres.online)]
          byServer[srv.id] = ids
          for (const uid of ids) online.add(uid)
        }
      })

      const replayed = bufferedEvents.slice(bufStart)
      committed = true
      if (hydratingSeq === seq) {
        hydratingSeq = null
        bufferedEvents.length = 0
      }
      const baseHydrated = applyAttentionSnapshot({
        ...snapshot, hydrated: true, hydratedAt: Date.now(), me, servers, channels, channelsByServer,
        categoriesByServer: includeCategories ? categoriesByServer : snapshot.categoriesByServer,
        dms: dms.conversations, friends: nextFriends,
        machines: machs ? byId(machs.machines) : snapshot.machines, bots: nextBots,
        schedules: win ? (schedules ?? null) : snapshot.schedules,
        presence: includePresence ? { onlineUserIds: [...online], byServer } : snapshot.presence,
        messagesByChannel: filterKeys(snapshot.messagesByChannel, channels),
        membersByServer: filterKeys(snapshot.membersByServer, servers),
        membersByChannel: filterKeys(snapshot.membersByChannel, channels),
      }, att, marks, seenMentions)
      const directVisibleBotIds = friendsRes
        ? acceptedIds
        : new Set(collectDirectBotProfilesFromDms(dms.conversations).keys())
      let hydrated = maskNonServerBotsOutsideAccepted(baseHydrated, directVisibleBotIds)
      if (failClosedPreserved) hydrated = maskPreservedServerBotSurfaces(hydrated)
      applyEvents(hydrated, replayed)
      return snapshot
    } finally {
      if (hydratingSeq === seq) {
        hydratingSeq = null
        const leftover = !committed && !isStale(g, seq) && bufferedEvents.length ? bufferedEvents.splice(0) : []
        bufferedEvents.length = 0
        if (leftover.length) applyEvents(snapshot, leftover)
      }
    }
  }

  async function guardedLoad<T, R>(
    key: string, run: (signal: AbortSignal) => Promise<T>, commitLoad: (val: T) => [AlookStateSnapshot, R],
  ): Promise<R | null> {
    if (isClosed()) return null
    const g = gen
    const seq = (loadSeqByKey.get(key) ?? 0) + 1
    loadSeqByKey.set(key, seq)
    const val = await run(ensureSignal())
    if (isStale(g) || loadSeqByKey.get(key) !== seq) return null
    const [nextSnap, result] = commitLoad(val)
    setSnapshot(nextSnap)
    return result
  }

  const loadChannel: AlookState["loadChannel"] = (id, q) =>
    guardedLoad(`ch:${id}`, (s) => client.messages.list(id, q, { signal: s }), (page) => {
      const merged = mergeMessagesPage(snapshot.messagesByChannel[id], page, Boolean(q?.cursor))
      return [{ ...snapshot, messagesByChannel: { ...snapshot.messagesByChannel, [id]: merged } }, merged]
    })
  const loadMembers: AlookState["loadMembers"] = (id, p) =>
    guardedLoad(`srvMem:${id}`, async (s) => (await client.servers.listMembers(id, p, { signal: s })).members,
      (m) => [{ ...snapshot, membersByServer: { ...snapshot.membersByServer, [id]: m } }, m])
  const loadChannelMembers: AlookState["loadChannelMembers"] = (id, q) =>
    guardedLoad(`chMem:${id}`,
      async (s) => (await client.channels.listMembers(id, { relation: "access", ...q }, { signal: s })).members,
      (m) => [{ ...snapshot, membersByChannel: { ...snapshot.membersByChannel, [id]: m } }, m])

  async function reconcile(): Promise<AlookStateSnapshot> {
    if (isClosed()) return snapshot
    const g = gen
    const prev = [
      [Object.keys(snapshot.messagesByChannel), () => snapshot.channels, loadChannel, "loadChannel"],
      [Object.keys(snapshot.membersByServer), () => snapshot.servers, loadMembers, "loadMembers"],
      [Object.keys(snapshot.membersByChannel), () => snapshot.channels, loadChannelMembers, "loadChannelMembers"],
    ] as const
    await hydrate(true)
    if (isStale(g)) return snapshot
    await Promise.all(prev.flatMap(([ids, valid, fn, phase]) =>
      ids.filter((id) => id in valid()).map((id) => fn(id).catch((err) => reportErr(err, { phase, targetId: id }))),
    ))
    return snapshot
  }

  return {
    stream, hydrate, reconcile, loadChannel, loadMembers, loadChannelMembers,
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    start: () => {
      if (startPromise) return startPromise
      if (isClosed()) {
        gen += 1
        unsubStream = stream.onAny(handleFrame)
      }
      const g = gen
      const newlyStarted = lifecycle !== "running"
      lifecycle = "running"
      if (newlyStarted) (hasClosed ? stream.reconnect : stream.start)()
      const p = hydrate()
        .catch((err) => {
          if (newlyStarted && g === gen) {
            lifecycle = "idle"
            hasClosed = true
            stream.close()
            if (snapshot.phase !== "disconnected") setSnapshot({ ...snapshot, phase: "disconnected" })
          }
          throw err
        })
        .finally(() => { if (startPromise === p) startPromise = null })
      return (startPromise = p)
    },
    close: () => {
      if (isClosed()) return
      lifecycle = "closed"
      hasClosed = true
      startPromise = null
      gen += 1
      activeAbort?.abort()
      activeAbort = null
      pendingRefreshes.clear()
      dirtyRefreshes.clear()
      hydratingSeq = null
      bufferedEvents.length = 0
      inFlightBotRefreshes.clear()
      unsubStream?.()
      unsubStream = null
      stream.close()
      if (snapshot.phase !== "disconnected") setSnapshot({ ...snapshot, phase: "disconnected" })
    },
  }
}

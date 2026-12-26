import type {
  AccountAttentionSnapshot,
  CommunityAcceptedFriendsRead,
  CommunityBlockedFriendsRead,
  CommunityCategoryResource,
  CommunityChannelResource,
  CommunityDmsRead,
  CommunityMachineSummary,
  CommunityMembersRead,
  CommunityPendingFriendsRead,
  CommunityServerMembersRead,
  ScheduleListResponse,
} from "@alook/shared"
import {
  isCommunityBrowserEventBatchCandidate,
  isCommunityEventCandidate,
} from "@alook/shared/community-contract"
import type { AlookClient } from "./client"
import type { ChannelMembersListQuery } from "./domains/channels"
import type { MessagesListQuery } from "./domains/messages"
import type { ServerMembersListQuery } from "./domains/servers"
import { isAbortError } from "./errors"
import {
  applyStreamEvent,
  buildChannelMessagesState,
  buildFriendsState,
  buildHydratedSnapshot,
  buildUnreadMap,
  createEmptyStateSnapshot,
  normalizeMarks,
  type AlookHydrateFriendsBundle,
  type AlookHydrateMarkWire,
  type AlookStateBot,
  type AlookStateChannelMessages,
  type AlookStateRefreshHint,
  type AlookStateServer,
  type AlookStateSnapshot,
} from "./state-reducer"
import type { AlookClientStreamOptions, AlookStream, AlookStreamMessage, AlookStreamPhase } from "./stream"
import { isPromiseLike } from "./stream-frame"

export type {
  AlookStateBot,
  AlookStateBotTask,
  AlookStateChannelMessages,
  AlookStateFriends,
  AlookStateMarkItem,
  AlookStatePresence,
  AlookStateServer,
  AlookStateSnapshot,
  AlookStateUnreadEntry,
} from "./state-reducer"

export type AlookStateErrorContext = {
  phase: "hydrate" | "reconcile" | "refresh" | "loadChannel" | "loadMembers" | "subscriber"
  targetId?: string
}

export type AlookStateScheduleOption = boolean | { from: string; to: string }
export type AlookStateListener = (snapshot: AlookStateSnapshot) => void | Promise<void>
export type AlookStateClient = Pick<
  AlookClient,
  "me" | "servers" | "channels" | "messages" | "friends" | "machines" | "bots" | "schedule" | "createStream"
>

export type AlookStateOptions = {
  stream?: AlookStream | AlookClientStreamOptions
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
  loadChannel(
    channelId: string,
    query?: Omit<MessagesListQuery, "entry">,
  ): Promise<AlookStateChannelMessages | null>
  loadMembers(
    serverId: string,
    params?: ServerMembersListQuery,
  ): Promise<ReadonlyArray<CommunityServerMembersRead["members"][number]> | null>
  loadChannelMembers(
    channelId: string,
    query?: ChannelMembersListQuery,
  ): Promise<ReadonlyArray<CommunityMembersRead["members"][number]> | null>
  getSnapshot(): AlookStateSnapshot
  subscribe(listener: AlookStateListener): () => void
  readonly stream: AlookStream
}

const ONE_DAY_MS = 86_400_000
const THIRTY_DAYS_MS = 30 * ONE_DAY_MS
const PUBLIC_STREAM_KEYS: ReadonlyArray<keyof AlookClientStreamOptions> = [
  "WebSocket", "clientKind", "communityContract", "tokenTimeoutMs", "connectTimeoutMs",
  "reconnectInitMs", "reconnectMaxMs", "heartbeatIntervalMs", "livenessIntervalMs",
  "livenessTimeoutMs", "roomRenewIntervalMs", "maxPendingAdmissions", "onAuthenticated",
  "onDisconnect", "onError", "onContractMismatch", "onDroppedFrame",
]

const isStreamInstance = (value: AlookStream | AlookClientStreamOptions | undefined): value is AlookStream =>
  Boolean(
    value
    && typeof (value as AlookStream).start === "function"
    && typeof (value as AlookStream).onAny === "function",
  )

function resolveScheduleWindow(opt: AlookStateScheduleOption): { from: string; to: string } | null {
  if (!opt) return null
  if (typeof opt === "object") return { from: opt.from, to: opt.to }
  const now = Date.now()
  return {
    from: new Date(now - ONE_DAY_MS).toISOString(),
    to: new Date(now + THIRTY_DAYS_MS).toISOString(),
  }
}

function pickPublicStreamOptions(
  raw: AlookClientStreamOptions | undefined,
  onPhaseChange: (phase: AlookStreamPhase) => void,
  onReconnect: (info: { reconnectDurationMs: number }) => void,
): AlookClientStreamOptions {
  const out: Record<string, unknown> = {}
  if (raw) {
    for (const key of PUBLIC_STREAM_KEYS) if (raw[key] !== undefined) out[key] = raw[key]
  }
  return {
    ...(out as AlookClientStreamOptions),
    onPhaseChange: (phase) => {
      onPhaseChange(phase)
      raw?.onPhaseChange?.(phase)
    },
    onReconnect: (info) => {
      onReconnect(info)
      raw?.onReconnect?.(info)
    },
  }
}

export function createAlookState(client: AlookStateClient, options: AlookStateOptions = {}): AlookState {
  const on = (v: boolean | undefined) => v ?? true
  const includeSchedules = options.includeSchedules ?? true
  const [includePresence, includeMarks, includeFriends, includeCategories, includeBots, includeMachines] = [
    on(options.includePresence), on(options.includeMarks), on(options.includeFriends),
    on(options.includeCategories), on(options.includeBots), on(options.includeMachines),
  ]
  const reportError = options.onError

  let snapshot = createEmptyStateSnapshot()
  let lifecycleGen = 0
  let hydrateSeq = 0
  let started = false
  let closed = false
  let activeAbort: AbortController | null = null
  const listeners = new Set<AlookStateListener>()
  const pendingRefreshes = new Set<AlookStateRefreshHint>()

  const notify = () => {
    const current = snapshot
    for (const listener of [...listeners]) {
      try {
        const res: unknown = listener(current)
        if (isPromiseLike(res)) {
          void Promise.resolve(res).catch((err) => reportError?.(err, { phase: "subscriber" }))
        }
      } catch (err) {
        reportError?.(err, { phase: "subscriber" })
      }
    }
  }

  const setSnapshot = (nextSnap: AlookStateSnapshot) => {
    if (nextSnap === snapshot) return
    snapshot = nextSnap
    notify()
  }

  const ensureSignal = (): AbortSignal => {
    if (!activeAbort || activeAbort.signal.aborted) activeAbort = new AbortController()
    return activeAbort.signal
  }

  const isStale = (gen: number, seq?: number): boolean =>
    closed || gen !== lifecycleGen || (seq !== undefined && seq < hydrateSeq)

  const reportAsyncError = (err: unknown, context: AlookStateErrorContext) => {
    if (!closed && !isAbortError(err)) reportError?.(err, context)
  }

  const fetchFriendsBundle = async (signal: AbortSignal): Promise<AlookHydrateFriendsBundle> => {
    const [accepted, pending, blocked, presence] = await Promise.all([
      client.friends.list<CommunityAcceptedFriendsRead>("accepted", undefined, { signal }),
      client.friends.list<CommunityPendingFriendsRead>("pending", undefined, { signal }),
      client.friends.list<CommunityBlockedFriendsRead>("blocked", undefined, { signal }),
      includePresence ? client.friends.getPresence({ signal }) : Promise.resolve(undefined),
    ])
    return { accepted, pending, blocked, presence }
  }

  const runRefresh = async (hint: AlookStateRefreshHint, gen: number, signal: AbortSignal) => {
    if (hint === "servers") {
      await hydrate()
      return
    }
    if (hint === "schedules") {
      const window = resolveScheduleWindow(includeSchedules)
      if (!window) return
      const schedules = await client.schedule.listEvents(window, { signal })
      if (!isStale(gen)) setSnapshot({ ...snapshot, schedules })
      return
    }
    if (hint === "friends") {
      if (!includeFriends) return
      const bundle = await fetchFriendsBundle(signal)
      if (isStale(gen)) return
      const online = new Set([...snapshot.presence.onlineUserIds, ...(bundle.presence?.online ?? [])])
      setSnapshot({
        ...snapshot,
        friends: buildFriendsState(bundle),
        presence: bundle.presence ? { ...snapshot.presence, onlineUserIds: [...online] } : snapshot.presence,
      })
      return
    }

    const [attention, marksRes] = await Promise.all([
      client.me.getAttention({ includeReadState: true }, { signal }),
      hint === "inbox" && includeMarks
        ? client.me.getMarks<{ marked: AlookHydrateMarkWire[] }>({ signal })
        : Promise.resolve(undefined),
    ])
    if (isStale(gen)) return
    const nextAttention = attention && !attention.stale ? attention : snapshot.attention
    setSnapshot({
      ...snapshot,
      attention: nextAttention,
      readState: nextAttention?.readState ?? snapshot.readState,
      unreadByChannel: buildUnreadMap(Object.values(snapshot.servers), snapshot.dms, nextAttention),
      marks: marksRes ? normalizeMarks(marksRes.marked) : snapshot.marks,
    })
  }

  const scheduleRefresh = (hint: AlookStateRefreshHint) => {
    if (closed || pendingRefreshes.has(hint)) return
    pendingRefreshes.add(hint)
    void runRefresh(hint, lifecycleGen, ensureSignal())
      .catch((err) => reportAsyncError(err, { phase: "refresh", targetId: hint }))
      .finally(() => {
        pendingRefreshes.delete(hint)
      })
  }

  const handleFrame = (frame: AlookStreamMessage) => {
    if (closed) return
    const events: AlookStreamMessage[] = isCommunityBrowserEventBatchCandidate(frame) && Array.isArray(frame.events)
      ? frame.events.filter(isCommunityEventCandidate)
      : isCommunityEventCandidate(frame)
        ? [frame]
        : []
    if (events.length === 0) return

    let cur = snapshot
    let changed = false
    const hints = new Set<AlookStateRefreshHint>()
    for (const ev of events) {
      const res = applyStreamEvent(cur, ev)
      cur = res.state
      if (res.changed) changed = true
      if (res.refresh) hints.add(res.refresh)
    }
    if (changed) setSnapshot(cur)
    for (const hint of hints) scheduleRefresh(hint)
  }

  const streamInput = options.stream
  const ownsStream = !isStreamInstance(streamInput)
  const stream: AlookStream = isStreamInstance(streamInput)
    ? streamInput
    : client.createStream(
        pickPublicStreamOptions(
          streamInput,
          (phase) => {
            if (!closed && snapshot.phase !== phase) setSnapshot({ ...snapshot, phase })
          },
          () => {
            void reconcile().catch((err) => reportAsyncError(err, { phase: "reconcile" }))
          },
        ),
      )

  if (!ownsStream && stream.getPhase() !== snapshot.phase) snapshot = { ...snapshot, phase: stream.getPhase() }
  let unsubStream: (() => void) | null = stream.onAny(handleFrame)

  async function hydrate(): Promise<AlookStateSnapshot> {
    const gen = lifecycleGen
    const seq = ++hydrateSeq
    const signal = ensureSignal()
    const scheduleWindow = resolveScheduleWindow(includeSchedules)
    const none = Promise.resolve(undefined)

    const [me, serversRes, dms, attention, marksRes, friends, machinesRes, botsRes, schedules] = await Promise.all([
      client.me.getProfile({ signal }),
      client.servers.list<{ servers: AlookStateServer[] }>({ signal }),
      client.me.getDms<CommunityDmsRead>({ signal }),
      client.me.getAttention<AccountAttentionSnapshot & { stale?: boolean }>({ includeReadState: true }, { signal }),
      includeMarks ? client.me.getMarks<{ marked: AlookHydrateMarkWire[] }>({ signal }) : none,
      includeFriends ? fetchFriendsBundle(signal) : none,
      includeMachines ? client.machines.list<{ machines: CommunityMachineSummary[] }>("list", { signal }) : none,
      includeBots ? client.bots.list<{ bots: AlookStateBot[] }>({ signal }) : none,
      scheduleWindow
        ? client.schedule.listEvents(scheduleWindow, { signal })
        : Promise.resolve<ScheduleListResponse | null>(null),
    ])
    if (isStale(gen, seq)) return snapshot

    const perServer = await Promise.all(
      serversRes.servers.map(async (srv) => {
        const [chRes, catRes, presRes] = await Promise.all([
          client.servers.listChannels<{ channels: CommunityChannelResource[] }>(srv.id, undefined, { signal }),
          includeCategories
            ? client.servers.listCategories<{ categories: CommunityCategoryResource[] }>(srv.id, { signal })
            : none,
          includePresence ? client.servers.getPresence(srv.id, { signal }) : none,
        ])
        return { serverId: srv.id, channels: chRes.channels, categories: catRes?.categories, presence: presRes }
      }),
    )
    if (isStale(gen, seq)) return snapshot

    const channelsByServer = Object.fromEntries(perServer.map((x) => [x.serverId, x.channels]))
    const categoriesByServer = Object.fromEntries(
      perServer.flatMap((x) => (x.categories ? [[x.serverId, x.categories] as const] : [])),
    )
    const presenceByServer = Object.fromEntries(
      perServer.flatMap((x) => (x.presence ? [[x.serverId, x.presence] as const] : [])),
    )

    const payload = {
      me, servers: serversRes.servers, channelsByServer, dms, attention,
      ...(includeCategories ? { categoriesByServer } : {}),
      ...(marksRes ? { marks: marksRes.marked } : {}),
      ...(friends ? { friends } : {}),
      ...(machinesRes ? { machines: machinesRes.machines } : {}),
      ...(botsRes ? { bots: botsRes.bots } : {}),
      ...(scheduleWindow ? { schedules } : {}),
      ...(includePresence ? { presenceByServer } : {}),
    }
    setSnapshot(buildHydratedSnapshot(snapshot, payload, Date.now()))
    return snapshot
  }

  async function guardedLoad<T>(
    run: (signal: AbortSignal) => Promise<T>,
    commit: (val: T) => AlookStateSnapshot,
  ): Promise<T | null> {
    const gen = lifecycleGen
    const val = await run(ensureSignal())
    if (isStale(gen)) return null
    setSnapshot(commit(val))
    return val
  }

  const loadChannel: AlookState["loadChannel"] = (channelId, query) =>
    guardedLoad(
      async (signal) => buildChannelMessagesState(await client.messages.list(channelId, query, { signal })),
      (entry) => ({ ...snapshot, messagesByChannel: { ...snapshot.messagesByChannel, [channelId]: entry } }),
    )

  const loadMembers: AlookState["loadMembers"] = (serverId, params) =>
    guardedLoad(
      async (signal) => (await client.servers.listMembers(serverId, params, { signal })).members,
      (members) => ({ ...snapshot, membersByServer: { ...snapshot.membersByServer, [serverId]: members } }),
    )

  const loadChannelMembers: AlookState["loadChannelMembers"] = (channelId, query) =>
    guardedLoad(
      async (signal) =>
        (await client.channels.listMembers(channelId, { relation: "access", ...query }, { signal })).members,
      (members) => ({ ...snapshot, membersByChannel: { ...snapshot.membersByChannel, [channelId]: members } }),
    )

  async function reconcile(): Promise<AlookStateSnapshot> {
    const gen = lifecycleGen
    const chIds = Object.keys(snapshot.messagesByChannel)
    const srvMemIds = Object.keys(snapshot.membersByServer)
    const chMemIds = Object.keys(snapshot.membersByChannel)
    await hydrate()
    if (isStale(gen)) return snapshot

    const guard = (p: Promise<unknown>, phase: "loadChannel" | "loadMembers", targetId: string) =>
      p.catch((err) => reportAsyncError(err, { phase, targetId }))

    await Promise.all([
      ...chIds.filter((id) => id in snapshot.channels).map((id) => guard(loadChannel(id), "loadChannel", id)),
      ...srvMemIds.filter((id) => id in snapshot.servers).map((id) => guard(loadMembers(id), "loadMembers", id)),
      ...chMemIds
        .filter((id) => id in snapshot.channels)
        .map((id) => guard(loadChannelMembers(id), "loadMembers", id)),
    ])
    return snapshot
  }

  return {
    stream,
    start: async () => {
      if (closed) {
        closed = false
        lifecycleGen += 1
        unsubStream = stream.onAny(handleFrame)
      }
      if (!started) {
        started = true
        if (ownsStream || stream.getPhase() === "disconnected") stream.start()
      }
      return hydrate()
    },
    close: () => {
      if (closed) return
      closed = true
      started = false
      lifecycleGen += 1
      activeAbort?.abort()
      activeAbort = null
      pendingRefreshes.clear()
      unsubStream?.()
      unsubStream = null
      if (ownsStream) stream.close()
      if (snapshot.phase !== "disconnected") snapshot = { ...snapshot, phase: "disconnected" }
    },
    hydrate,
    reconcile,
    loadChannel,
    loadMembers,
    loadChannelMembers,
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

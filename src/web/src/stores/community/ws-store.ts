import type { Presence as CommunityPresence } from "@/lib/community/models/people"
import { isOwnedBotRuntimeOnline, runtimeSuppressesBotActivity } from "@/lib/community/bots/bot-activity-status"
import {
  isBotActivityActive,
  type BotContextUsage,
  type OwnedBotRuntimeEntry,
} from "@alook/shared"
import { useSelector } from "@tanstack/react-store"
import { createStore } from "@tanstack/store"
import type { CommunityApiError } from "@/lib/errors"

// Cap the seen-message set to bound memory. Mirrors the current dedup logic
// in `hooks/community/use-community-ws.ts` (grow to 500, trim to the newest
// 400). Extracted as constants so the tests can assert the boundary directly.
export const SEEN_MESSAGE_MAX = 500
export const SEEN_MESSAGE_TRIM_TO = 400
export const SEEN_DELIVERY_OPERATION_MAX = 500
export const SEEN_DELIVERY_OPERATION_TRIM_TO = 400
export const CHANNEL_TITLE_MAX = 500
const SELF_CREATE_GRANT_TTL_MS = 30_000

type DeliveryOperationObservationResult = "new" | "retryable" | "duplicate" | "conflict"
type DeliveryOperationState = {
  digest: string
  completed: boolean
}

type PresenceRevisionState = {
  viewerId: string | null
  accountEpoch: number
  revision: number
  botActivityRevision: number
}
export type CommunityWsConnectionStatus = "connected" | "reconnecting" | "failed"

const NOOP_RECONNECT = () => undefined

function areBotContextUsagesEqual(prev: BotContextUsage | undefined, next: BotContextUsage): boolean {
  return prev !== undefined && prev.used === next.used && (prev.limit ?? null) === (next.limit ?? null)
}

function areBotRuntimeEntriesEqual(prev: OwnedBotRuntimeEntry | undefined, next: OwnedBotRuntimeEntry): boolean {
  if (!prev || prev.botId !== next.botId || prev.machineId !== next.machineId
    || prev.online !== next.online || prev.state !== next.state
    || prev.clones.length !== next.clones.length) return false
  return prev.clones.every((a, i) => {
    const b = next.clones[i]!
    return a.id === b.id && a.purpose === b.purpose && a.status === b.status
      && a.createdAt === b.createdAt && (a.workingSince ?? null) === (b.workingSince ?? null)
      && (a.backend ?? null) === (b.backend ?? null)
      && (a.model ?? null) === (b.model ?? null)
  })
}

function replaceMapIfChanged<T>(
  current: Map<string, T>,
  entries: ReadonlyArray<readonly [string, T]>,
  equals: (prev: T | undefined, next: T) => boolean,
): { map: Map<string, T>; changed: boolean } {
  const next = new Map(entries)
  const changed = next.size !== current.size
    || [...next].some(([key, value]) => !equals(current.get(key), value))
  return changed ? { map: next, changed: true } : { map: current, changed: false }
}

function deleteMapKeys<T>(current: Map<string, T>, keys: Iterable<string>): Map<string, T> | null {
  let next: Map<string, T> | null = null
  for (const key of keys) {
    if ((next ?? current).has(key)) (next ??= new Map(current)).delete(key)
  }
  return next
}

function trimFifoEntries<K>(
  collection: { size: number; keys(): IterableIterator<K>; delete(k: K): boolean },
  max: number,
  trimTo: number,
): void {
  if (collection.size <= max) return
  let excess = collection.size - trimTo
  for (const oldest of collection.keys()) {
    collection.delete(oldest)
    excess -= 1
    if (excess <= 0) break
  }
}

type LiveBotActivity = {
  statusEmoji: string | null
  statusText: string | null
}

type BotActivityInput = { userId: string; statusEmoji: string | null; statusText: string | null }

type ChannelAccessScope = {
  serverId: string | null
  parentChannelId?: string | null
  generation: number
  revoked: boolean
  denialCode?: CommunityApiError["code"]
  pendingSelfCreateGrantUntil?: number
}

type ChannelGrantInput = {
  serverId: string | null
  channelId: string
  parentChannelId?: string | null
  expectGrantEcho?: boolean
}

const accountScopedState = () => ({
  channelAccessScopes: new Map<string, ChannelAccessScope>(),
  serverAccessGenerations: new Map<string, number>(),
  revokedServerIds: new Set<string>(),
  disconnectEpoch: 0,
  presenceRevision: 0,
  botActivityById: new Map<string, LiveBotActivity | null>(),
  botRuntimeById: new Map<string, OwnedBotRuntimeEntry>(),
  botContextUsageById: new Map<string, BotContextUsage>(),
  channelTitleById: new Map<string, string>(),
  botRuntimeHydrated: false,
})

const initialState = () => ({
  ...accountScopedState(),
  accessEpoch: 0,
  accessConnected: false,
  connectionStatus: "connected" as CommunityWsConnectionStatus,
  reconnectNow: NOOP_RECONNECT as () => void,
  profileViewerId: null as string | null,
  profileAccountEpoch: 0,
  presenceByUserId: new Map<string, CommunityPresence>(),
  presenceRevisionsByUserId: new Map<string, number>(),
  hasBotTasks: false,
  seenMessageIds: new Set<string>(),
  seenDeliveryOperations: new Map<string, DeliveryOperationState>(),
})

export type CommunityWsStoreState = ReturnType<typeof initialState>

export function communityScopeAllowsAccess(
  state: Pick<CommunityWsStoreState, "revokedServerIds" | "channelAccessScopes">,
  scope: { serverId?: string | null; channelId?: string; parentChannelId?: string | null },
) {
  const channel = scope.channelId ? state.channelAccessScopes.get(scope.channelId) : undefined
  const serverId = scope.serverId ?? channel?.serverId
  const parentId = scope.parentChannelId ?? channel?.parentChannelId
  return !((serverId && state.revokedServerIds.has(serverId))
    || channel?.revoked || (parentId && state.channelAccessScopes.get(parentId)?.revoked))
}

export function createCommunityWsStore(viewerId: string | null, publishPresence?: (patches: ReadonlyMap<string, CommunityPresence>) => void) {
  let livePresenceByUserId = new Map<string, CommunityPresence>()
  let livePresenceRevisions = new Map<string, number>()
  let livePresenceRevision = 0
  let liveBotActivityRevisions = new Map<string, number>()
  let liveBotActivityRevision = 0
  let liveChannelTitleRevisions = new Map<string, number>()
  let liveChannelTitleRevision = 0
  let liveSeenMessageIds = new Set<string>()
  let liveSeenDeliveryOperations = new Map<string, DeliveryOperationState>()
  let pendingChanged = new Map<string, CommunityPresence>()
  let presenceFlushScheduled = false
  let presenceFlushEpoch = 0

  const store = createStore(
    {
      ...initialState(),
      presenceByUserId: livePresenceByUserId,
      presenceRevisionsByUserId: livePresenceRevisions,
      seenMessageIds: liveSeenMessageIds,
      seenDeliveryOperations: liveSeenDeliveryOperations,
    },
    ({ setState, get }) => {
  const resetLiveTrackers = () => {
    presenceFlushEpoch += 1
    presenceFlushScheduled = false
    livePresenceRevision = 0
    livePresenceByUserId = new Map()
    livePresenceRevisions = new Map()
    liveBotActivityRevision = 0
    liveBotActivityRevisions = new Map()
    liveChannelTitleRevision = 0
    liveChannelTitleRevisions = new Map()
    pendingChanged = new Map()
  }

  const commitStateWithPresence = (extra?: Partial<CommunityWsStoreState>) => {
    presenceFlushScheduled = false
    const committedPresence = new Map(livePresenceByUserId)
    livePresenceByUserId = committedPresence
    const changed = pendingChanged
    pendingChanged = new Map()
    setState((state) => ({
      ...state,
      ...extra,
      presenceRevision: livePresenceRevision,
      presenceByUserId: committedPresence,
      presenceRevisionsByUserId: livePresenceRevisions,
    }))
    if (changed.size > 0) publishPresence?.(changed)
  }

  const schedulePresenceFlush = () => {
    if (presenceFlushScheduled) return
    presenceFlushScheduled = true
    const scheduledEpoch = presenceFlushEpoch
    queueMicrotask(() => {
      if (scheduledEpoch !== presenceFlushEpoch || !presenceFlushScheduled) return
      commitStateWithPresence()
    })
  }

  const isStaleSnapshot = (snapshot: PresenceRevisionState) => {
    const state = get()
    return !snapshot.viewerId
      || snapshot.viewerId !== state.profileViewerId
      || snapshot.accountEpoch !== state.profileAccountEpoch
  }

  const writeBotActivityEntries = (
    current: Map<string, LiveBotActivity | null>,
    entries: readonly BotActivityInput[],
    options: { coveredUserIds?: Iterable<string>; guardRevision?: number },
  ): Map<string, LiveBotActivity | null> | null => {
    let next: Map<string, LiveBotActivity | null> | null = null
    const activeIds = options.coveredUserIds ? new Set<string>() : null
    const nextRevision = liveBotActivityRevision + 1
    let revisionTouched = false
    for (const { userId, statusEmoji, statusText } of entries) {
      if (options.guardRevision !== undefined) {
        if ((liveBotActivityRevisions.get(userId) ?? 0) > options.guardRevision) {
          if ((next ?? current).get(userId) === undefined) (next ??= new Map(current)).set(userId, null)
          continue
        }
      } else {
        liveBotActivityRevisions.set(userId, nextRevision)
        revisionTouched = true
      }
      const prev = (next ?? current).get(userId)
      if (isBotActivityActive(statusEmoji, statusText)) {
        activeIds?.add(userId)
        if (prev?.statusEmoji !== statusEmoji || prev.statusText !== statusText) {
          (next ??= new Map(current)).set(userId, { statusEmoji, statusText })
        }
      } else if (prev !== null) {
        (next ??= new Map(current)).set(userId, null)
      }
    }
    if (options.coveredUserIds) {
      for (const userId of options.coveredUserIds) {
        if (activeIds!.has(userId)) continue
        if ((next ?? current).get(userId) !== null) {
          (next ??= new Map(current)).set(userId, null)
        }
        liveBotActivityRevisions.set(userId, nextRevision)
        revisionTouched = true
      }
    }
    if (revisionTouched) liveBotActivityRevision = nextRevision
    return next
  }

  const applyPresenceEntries = (
    entries: Iterable<readonly [string, CommunityPresence]>,
    options: {
      guardRevision?: number
      collectOfflineActivity?: ReadonlyMap<string, LiveBotActivity | null>
    },
  ) => {
    const nextRevision = livePresenceRevision + 1
    const nextBotActivityRevision = liveBotActivityRevision + 1
    let changed = false
    let revisionTouched = false
    let botActivityRevisionTouched = false
    let offlineActivityIds: string[] | null = null
    for (const [userId, presence] of entries) {
      if (
        options.guardRevision !== undefined
        && (livePresenceRevisions.get(userId) ?? 0) > options.guardRevision
      ) {
        continue
      }
      if (livePresenceByUserId.get(userId) !== presence) {
        livePresenceByUserId.set(userId, presence)
        pendingChanged.set(userId, presence)
        changed = true
      }
      if (options.guardRevision === undefined) {
        livePresenceRevisions.set(userId, nextRevision)
        revisionTouched = true
        if (presence === "offline") {
          if (options.collectOfflineActivity?.has(userId)) {
            (offlineActivityIds ??= []).push(userId)
          } else {
            liveBotActivityRevisions.set(userId, nextBotActivityRevision)
            botActivityRevisionTouched = true
          }
        }
      }
    }
    if (revisionTouched) livePresenceRevision = nextRevision
    if (botActivityRevisionTouched) liveBotActivityRevision = nextBotActivityRevision
    return { changed, offlineActivityIds }
  }

  const writePresence = (
    snapshot: PresenceRevisionState,
    patches: ReadonlyMap<string, CommunityPresence> | readonly [string, CommunityPresence][],
    guardSnapshot: boolean,
    coalesce: boolean,
  ) => {
    if (isStaleSnapshot(snapshot)) return false
    const state = get()
    const { changed, offlineActivityIds } = applyPresenceEntries(
      patches instanceof Map ? patches.entries() : patches,
      guardSnapshot ? { guardRevision: snapshot.revision } : { collectOfflineActivity: state.botActivityById },
    )
    const nextBotActivity = offlineActivityIds
      ? writeBotActivityEntries(state.botActivityById, [], { coveredUserIds: offlineActivityIds })
      : null
    if (changed || nextBotActivity) {
      if (coalesce && !nextBotActivity) schedulePresenceFlush()
      else commitStateWithPresence(nextBotActivity ? { botActivityById: nextBotActivity } : undefined)
    }
    return true
  }

  const applyRuntimeTransition = (
    bots: readonly OwnedBotRuntimeEntry[],
    removedIds: readonly string[],
    nextRuntimeById: Map<string, OwnedBotRuntimeEntry> | null,
    nextHydrated: boolean,
    nextContextUsage: Map<string, BotContextUsage> | null,
  ) => {
    const state = get()
    const clearActivityIds: string[] = [...removedIds]
    const presencePatches: Array<[string, CommunityPresence]> = removedIds.map((id) => [id, "offline"])
    for (const entry of bots) {
      presencePatches.push([entry.botId, isOwnedBotRuntimeOnline(entry) ? "online" : "offline"])
      if (runtimeSuppressesBotActivity(entry, false, state.channelAccessScopes)) {
        clearActivityIds.push(entry.botId)
      }
    }
    const nextBotActivity = clearActivityIds.length > 0
      ? writeBotActivityEntries(state.botActivityById, [], { coveredUserIds: clearActivityIds })
      : null
    const presenceChanged = Boolean(state.profileViewerId && presencePatches.length > 0)
      && applyPresenceEntries(presencePatches, {}).changed
    const hydratedChanged = nextHydrated && !state.botRuntimeHydrated
    if (!nextRuntimeById && !hydratedChanged && !nextContextUsage && !nextBotActivity && !presenceChanged) return
    const patch: Partial<CommunityWsStoreState> = {
      ...(nextRuntimeById && { botRuntimeById: nextRuntimeById }),
      ...(hydratedChanged && { botRuntimeHydrated: true }),
      ...(nextContextUsage && { botContextUsageById: nextContextUsage }),
      ...(nextBotActivity && { botActivityById: nextBotActivity }),
    }
    if (presenceChanged) commitStateWithPresence(patch)
    else setState((prev) => ({ ...prev, ...patch }))
  }

  const beginPresenceSnapshot = (): PresenceRevisionState => ({
    viewerId: get().profileViewerId,
    accountEpoch: get().profileAccountEpoch,
    revision: livePresenceRevision,
    botActivityRevision: liveBotActivityRevision,
  })

  const applyBotActivitySnapshot = (
    coveredUserIds: Iterable<string>,
    entries: readonly BotActivityInput[],
  ) => {
    const next = writeBotActivityEntries(get().botActivityById, entries, { coveredUserIds })
    if (next) setState((state) => ({ ...state, botActivityById: next }))
  }

  const grantResourcesAccess = (
    serverIds: Iterable<string>,
    channels?: Iterable<ChannelGrantInput>,
  ) => {
    const current = get()
    let nextRevokedServers: Set<string> | null = null
    if (current.revokedServerIds.size > 0) {
      for (const serverId of serverIds) {
        const target = nextRevokedServers ?? current.revokedServerIds
        if (!target.has(serverId)) continue
        if (!nextRevokedServers) nextRevokedServers = new Set(current.revokedServerIds)
        nextRevokedServers.delete(serverId)
      }
    }

    let nextScopes: Map<string, ChannelAccessScope> | null = null
    if (channels) {
      const now = Date.now()
      for (const channel of channels) {
        const scopes = nextScopes ?? current.channelAccessScopes
        const previous = scopes.get(channel.channelId)
        const parentChannelId = channel.parentChannelId
        let pendingSelfCreateGrantUntil: number | undefined
        if (!previous?.revoked) {
          const prevGrant = previous?.pendingSelfCreateGrantUntil
          if (typeof prevGrant === "number" && now <= prevGrant) {
            pendingSelfCreateGrantUntil = prevGrant
          } else if (channel.expectGrantEcho && (previous?.generation ?? 0) === 0) {
            pendingSelfCreateGrantUntil = now + SELF_CREATE_GRANT_TTL_MS
          }
        }
        const parent = parentChannelId ? scopes.get(parentChannelId) : undefined
        const unchanged = previous !== undefined
          && !previous.revoked
          && previous.serverId === channel.serverId
          && previous.parentChannelId === parentChannelId
          && previous.denialCode === undefined
          && previous.pendingSelfCreateGrantUntil === pendingSelfCreateGrantUntil
          && !parent?.revoked
        if (unchanged) continue

        if (!nextScopes) nextScopes = new Map(current.channelAccessScopes)
        nextScopes.set(channel.channelId, {
          serverId: channel.serverId,
          parentChannelId,
          generation: previous?.generation ?? 0,
          revoked: false,
          ...(pendingSelfCreateGrantUntil !== undefined ? { pendingSelfCreateGrantUntil } : {}),
        })
        if (parent?.revoked && parentChannelId) {
          nextScopes.set(parentChannelId, {
            serverId: parent.serverId,
            parentChannelId: parent.parentChannelId,
            generation: parent.generation,
            revoked: false,
          })
        }
      }
    }

    if (!nextRevokedServers && !nextScopes) return
    setState((state) => ({
      ...state,
      ...(nextRevokedServers ? { revokedServerIds: nextRevokedServers } : {}),
      ...(nextScopes ? { channelAccessScopes: nextScopes } : {}),
    }))
  }

  return {
    activateProfileAccount: (viewerId: string | null) => {
      const state = get()
      if (state.profileViewerId === viewerId) return state.profileAccountEpoch
      const profileAccountEpoch = state.profileAccountEpoch + 1
      resetLiveTrackers()
      setState((prev) => ({
        ...prev,
        ...accountScopedState(),
        profileViewerId: viewerId,
        profileAccountEpoch,
        accessEpoch: prev.accessEpoch + 1,
        presenceByUserId: livePresenceByUserId,
        presenceRevisionsByUserId: livePresenceRevisions,
      }))
      return profileAccountEpoch
    },

    beginPresenceSnapshot,

    seedPresence: (
      snapshot: PresenceRevisionState,
      patches: ReadonlyMap<string, CommunityPresence> | readonly [string, CommunityPresence][],
    ) => writePresence(snapshot, patches, true, false),
    setPresence: (userId: string, presence: CommunityPresence) =>
      writePresence(beginPresenceSnapshot(), [[userId, presence]], false, true),
    setPresenceBatch: (
      patches: ReadonlyMap<string, CommunityPresence> | readonly [string, CommunityPresence][],
    ) => writePresence(beginPresenceSnapshot(), patches, false, false),
    forgetPresence: (userId: string) => {
      livePresenceRevision += 1
      livePresenceByUserId.delete(userId)
      pendingChanged.delete(userId)
      livePresenceRevisions.set(userId, livePresenceRevision)
      liveBotActivityRevision += 1
      liveBotActivityRevisions.set(userId, liveBotActivityRevision)
      const s = get()
      const botActivityById = deleteMapKeys(s.botActivityById, [userId])
      const botRuntimeById = deleteMapKeys(s.botRuntimeById, [userId])
      const botContextUsageById = deleteMapKeys(s.botContextUsageById, [userId])
      commitStateWithPresence({
        ...(botActivityById && { botActivityById }),
        ...(botRuntimeById && { botRuntimeById }),
        ...(botContextUsageById && { botContextUsageById }),
      })
    },

    setBotActivity: (userId: string, statusEmoji: string | null, statusText: string | null) => {
      applyBotActivitySnapshot([], [{ userId, statusEmoji, statusText }])
    },

    applyBotRuntimeSnapshot: (bots: readonly OwnedBotRuntimeEntry[]) => {
      const state = get()
      const incomingIds = new Set(bots.map((e) => e.botId))
      const droppedIds = [...state.botRuntimeById.keys()].filter((id) => !incomingIds.has(id))
      const nextBots = replaceMapIfChanged(
        state.botRuntimeById,
        bots.map((e) => [e.botId, e]),
        areBotRuntimeEntriesEqual,
      )
      const onlineIds = new Set(bots.filter(isOwnedBotRuntimeOnline).map((e) => e.botId))
      const botContextUsageById = deleteMapKeys(
        state.botContextUsageById,
        [...state.botContextUsageById.keys()].filter((id) => !onlineIds.has(id)),
      )
      applyRuntimeTransition(bots, droppedIds, nextBots.changed ? nextBots.map : null, true, botContextUsageById)
      return droppedIds
    },

    applyBotRuntimeUpdate: (bots: readonly OwnedBotRuntimeEntry[], removedBotIds?: readonly string[]) => {
      const state = get()
      const removed = removedBotIds ?? []
      let botRuntimeById = deleteMapKeys(state.botRuntimeById, removed)
      for (const entry of bots) {
        if (!areBotRuntimeEntriesEqual((botRuntimeById ?? state.botRuntimeById).get(entry.botId), entry)) {
          (botRuntimeById ??= new Map(state.botRuntimeById)).set(entry.botId, entry)
        }
      }
      const pruneIds = [...removed, ...bots.filter((e) => !isOwnedBotRuntimeOnline(e)).map((e) => e.botId)]
      const botContextUsageById = deleteMapKeys(state.botContextUsageById, pruneIds)
      applyRuntimeTransition(bots, removed, botRuntimeById, false, botContextUsageById)
    },

    applyBotContextUsage: (
      bots: ReadonlyArray<{ botId: string; contextUsage: BotContextUsage | null }>,
      snapshot?: boolean,
    ) => {
      const current = get().botContextUsageById
      if (snapshot) {
        const entries = bots.flatMap((b) => (b.contextUsage ? [[b.botId, b.contextUsage] as const] : []))
        const next = replaceMapIfChanged(current, entries, areBotContextUsagesEqual)
        if (next.changed) setState((state) => ({ ...state, botContextUsageById: next.map }))
        return
      }
      let next: Map<string, BotContextUsage> | null = null
      for (const { botId, contextUsage } of bots) {
        const target = next ?? current
        if (contextUsage === null) {
          if (target.has(botId)) (next ??= new Map(current)).delete(botId)
        } else if (!areBotContextUsagesEqual(target.get(botId), contextUsage)) {
          (next ??= new Map(current)).set(botId, contextUsage)
        }
      }
      if (next) setState((state) => ({ ...state, botContextUsageById: next }))
    },

    setChannelTitle: (channelId: string, name: string | null | undefined) => {
      if (!channelId) return
      liveChannelTitleRevision += 1
      liveChannelTitleRevisions.set(channelId, liveChannelTitleRevision)
      const trimmed = typeof name === "string" ? name.trim() : ""
      const current = get().channelTitleById
      if (!trimmed) {
        const next = deleteMapKeys(current, [channelId])
        if (next) setState((state) => ({ ...state, channelTitleById: next }))
        return
      }
      if (current.get(channelId) === trimmed) return
      const next = new Map(current)
      next.delete(channelId)
      next.set(channelId, trimmed)
      trimFifoEntries(next, CHANNEL_TITLE_MAX, CHANNEL_TITLE_MAX)
      setState((state) => ({ ...state, channelTitleById: next }))
    },

    deleteChannelTitles: (channelIds: Iterable<string>) => {
      const ids = [...channelIds]
      if (ids.length === 0) return
      liveChannelTitleRevision += 1
      for (const id of ids) liveChannelTitleRevisions.set(id, liveChannelTitleRevision)
      const next = deleteMapKeys(get().channelTitleById, ids)
      if (next) setState((state) => ({ ...state, channelTitleById: next }))
    },

    getChannelTitleRevision: (channelId: string) => liveChannelTitleRevisions.get(channelId) ?? 0,

    applyBotActivitySnapshot,

    seedBotActivity: (snapshot: PresenceRevisionState, entries: readonly BotActivityInput[]) => {
      if (isStaleSnapshot(snapshot)) return false
      const next = writeBotActivityEntries(get().botActivityById, entries, {
        guardRevision: snapshot.botActivityRevision,
      })
      if (next) setState((s) => ({ ...s, botActivityById: next }))
      return true
    },

  hasSeenMessage: (id: string) => liveSeenMessageIds.has(id),

  markSeenMessage: (id: string) => {
    if (liveSeenMessageIds.has(id)) return
    liveSeenMessageIds.add(id)
    trimFifoEntries(liveSeenMessageIds, SEEN_MESSAGE_MAX, SEEN_MESSAGE_TRIM_TO)
  },

  observeDeliveryOperation: (operationId: string, operationDigest: string): DeliveryOperationObservationResult => {
    const observed = liveSeenDeliveryOperations.get(operationId)
    if (observed !== undefined) {
      if (observed.digest !== operationDigest) return "conflict"
      return observed.completed ? "duplicate" : "retryable"
    }
    liveSeenDeliveryOperations.set(operationId, { digest: operationDigest, completed: false })
    trimFifoEntries(liveSeenDeliveryOperations, SEEN_DELIVERY_OPERATION_MAX, SEEN_DELIVERY_OPERATION_TRIM_TO)
    return "new"
  },

  completeDeliveryOperation: (operationId: string, operationDigest: string) => {
    const observed = liveSeenDeliveryOperations.get(operationId)
    if (!observed || observed.digest !== operationDigest) return false
    if (observed.completed) return true
    liveSeenDeliveryOperations.set(operationId, { ...observed, completed: true })
    return true
  },

  beginChannelMembershipChange: (
    serverId: string | null,
    channelId: string,
    options?: { preserveRevocation: boolean },
  ) => {
    const scopes = new Map(get().channelAccessScopes)
    const previous = scopes.get(channelId)
    if (
      !options?.preserveRevocation
      && typeof previous?.pendingSelfCreateGrantUntil === "number"
      && Date.now() <= previous.pendingSelfCreateGrantUntil
      && !previous.revoked
      && previous.serverId === serverId
    ) {
      const { pendingSelfCreateGrantUntil: _consumed, ...rest } = previous
      scopes.set(channelId, rest)
      setState((state) => ({ ...state, ...{ channelAccessScopes: scopes } }))
      return rest.generation
    }
    const generation = (previous?.generation ?? 0) + 1
    const { denialCode, pendingSelfCreateGrantUntil: _drop, ...prior } = previous ?? {}
    scopes.set(channelId, { ...prior, serverId, revoked: !!options?.preserveRevocation && !!previous?.revoked, generation,
      ...(options?.preserveRevocation && previous?.revoked && denialCode ? { denialCode } : {}) })
    setState((state) => ({ ...state, ...{ channelAccessScopes: scopes } }))
    return generation
  },

  observeChannelScope: (serverId: string | null, channelId: string, parentChannelId?: string | null) => {
    const previous = get().channelAccessScopes.get(channelId)
    if (previous?.serverId === serverId && (!parentChannelId || previous.parentChannelId === parentChannelId)) return
    const scopes = new Map(get().channelAccessScopes)
    scopes.set(channelId, { generation: 0, revoked: false, ...previous, serverId, ...(parentChannelId ? { parentChannelId } : {}) })
    setState((state) => ({ ...state, ...{ channelAccessScopes: scopes } }))
  },

  rememberChannelAccess: (
    serverId: string | null,
    channelId: string,
    parentChannelId?: string | null,
    options?: { expectGrantEcho?: boolean },
  ) => {
    grantResourcesAccess([], [{ serverId, channelId, parentChannelId, expectGrantEcho: options?.expectGrantEcho }])
  },

  grantResourcesAccess,

  revokeChannelAccess: (serverId: string | null, channelId: string, denialCode?: CommunityApiError["code"]) => {
    const scopes = new Map(get().channelAccessScopes)
    const affected = new Set([channelId])
    for (const [id, scope] of scopes) {
      if (scope.serverId === serverId && scope.parentChannelId === channelId) affected.add(id)
    }
    for (const id of affected) {
      const previous = scopes.get(id)
      const { pendingSelfCreateGrantUntil: _drop, ...prior } = previous ?? {}
      scopes.set(id, { serverId, ...prior, generation: (previous?.generation ?? 0) + (previous?.revoked ? 0 : 1), revoked: true,
        ...(denialCode ? { denialCode } : {}) })
    }
    const state = get()
    const suppressedIds: string[] = []
    for (const entry of state.botRuntimeById.values()) {
      if (runtimeSuppressesBotActivity(entry, false, scopes)) suppressedIds.push(entry.botId)
    }
    const nextBotActivity = suppressedIds.length > 0
      ? writeBotActivityEntries(state.botActivityById, [], { coveredUserIds: suppressedIds })
      : null
    setState((prev) => ({
      ...prev,
      channelAccessScopes: scopes,
      ...(nextBotActivity ? { botActivityById: nextBotActivity } : {}),
    }))
    return [...affected]
  },

  revokeServerAccess: (serverId: string) => {
    const revokedServerIds = new Set(get().revokedServerIds).add(serverId)
    const serverAccessGenerations = new Map(get().serverAccessGenerations)
    serverAccessGenerations.set(serverId, (serverAccessGenerations.get(serverId) ?? 0) + 1)
    setState((state) => ({ ...state, ...{ revokedServerIds, serverAccessGenerations, accessEpoch: get().accessEpoch + 1 } }))
  },

  grantServerAccess: (serverId: string) => {
    grantResourcesAccess([serverId])
  },

  isChannelAccessRevoked: (channelId: string, serverId?: string | null, parentChannelId?: string) =>
    !communityScopeAllowsAccess(get(), { channelId, serverId, parentChannelId }),

  markAccessDisconnected: () => {
    const current = get()
    let nextScopes: Map<string, ChannelAccessScope> | null = null
    for (const [id, scope] of current.channelAccessScopes) {
      if (scope.pendingSelfCreateGrantUntil === undefined) continue
      const { pendingSelfCreateGrantUntil: _drop, ...rest } = scope
      ;(nextScopes ??= new Map(current.channelAccessScopes)).set(id, rest)
    }
    if (!current.accessConnected && !nextScopes) return
    setState((state) => ({
      ...state,
      accessConnected: false,
      ...(current.accessConnected ? { disconnectEpoch: state.disconnectEpoch + 1 } : {}),
      ...(nextScopes ? { channelAccessScopes: nextScopes } : {}),
    }))
  },

  markAccessConnected: () => setState((state) => ({ ...state, ...{ accessConnected: true } })),

  setConnectionStatus: (connectionStatus: CommunityWsConnectionStatus) => {
    if (get().connectionStatus === connectionStatus) return
    setState((state) => ({ ...state, ...{ connectionStatus } }))
  },

  setHasBotTasks: (hasBotTasks: boolean) => {
    if (get().hasBotTasks === hasBotTasks) return
    setState((state) => ({ ...state, hasBotTasks }))
  },

  bindReconnectNow: (reconnectNow: () => void) => setState((state) => ({ ...state, ...{ reconnectNow } })),

    reset: () => {
      resetLiveTrackers()
      liveSeenMessageIds = new Set()
      liveSeenDeliveryOperations = new Map()
      setState((prev) => ({
        ...prev,
        ...initialState(),
        presenceByUserId: livePresenceByUserId,
        presenceRevisionsByUserId: livePresenceRevisions,
        seenMessageIds: liveSeenMessageIds,
        seenDeliveryOperations: liveSeenDeliveryOperations,
        profileAccountEpoch: prev.profileAccountEpoch + 1,
      }))
    },
  }
  })
  store.actions.activateProfileAccount(viewerId)
  return store
}

export type CommunityWsStore = ReturnType<typeof createCommunityWsStore>

const NOOP_SUBSCRIPTION = Object.freeze({ unsubscribe: () => undefined })
const EMPTY_WS_STATE: CommunityWsStoreState = Object.freeze(initialState())

export const EMPTY_WS_STORE = Object.freeze({
  state: EMPTY_WS_STATE,
  get: () => EMPTY_WS_STATE,
  subscribe: () => NOOP_SUBSCRIPTION,
})

export function useCommunityWsSelector<T>(
  wsStore: CommunityWsStore | null | undefined,
  selector: (state: CommunityWsStoreState) => T,
  options?: { enabled?: boolean; compare?: (a: T, b: T) => boolean },
): T {
  return useSelector<CommunityWsStoreState, T>(
    options?.enabled === false ? EMPTY_WS_STORE : (wsStore ?? EMPTY_WS_STORE),
    selector,
    options?.compare ? { compare: options.compare } : undefined,
  )
}

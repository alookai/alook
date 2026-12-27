import type { Presence as CommunityPresence } from "@/lib/community/models/people"
import {
  isBotActivityActive,
  type BotContextUsage,
  type OwnedBotRuntimeEntry,
} from "@alook/shared"
import { createStore } from "@tanstack/store"
import type { CommunityApiError } from "@/lib/errors"

// Cap the seen-message set to bound memory. Mirrors the current dedup logic
// in `hooks/community/use-community-ws.ts` (grow to 500, trim to the newest
// 400). Extracted as constants so the tests can assert the boundary directly.
export const SEEN_MESSAGE_MAX = 500
export const SEEN_MESSAGE_TRIM_TO = 400
export const SEEN_DELIVERY_OPERATION_MAX = 500
export const SEEN_DELIVERY_OPERATION_TRIM_TO = 400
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
  items: readonly T[],
  keyOf: (item: T) => string,
  equals: (prev: T | undefined, next: T) => boolean,
): { map: Map<string, T>; changed: boolean } {
  const changed = items.length !== current.size || items.some((item) => !equals(current.get(keyOf(item)), item))
  return changed ? { map: new Map(items.map((item) => [keyOf(item), item])), changed: true } : { map: current, changed: false }
}

type LiveBotActivity = {
  statusEmoji: string | null
  statusText: string | null
}

type ChannelAccessScope = {
  serverId: string | null
  parentChannelId?: string | null
  generation: number
  revoked: boolean
  denialCode?: CommunityApiError["code"]
  pendingSelfCreateGrantUntil?: number
}

export type CommunityWsStoreState = {
  accessEpoch: number
  serverAccessGenerations: Map<string, number>
  channelAccessScopes: Map<string, ChannelAccessScope>
  revokedServerIds: Set<string>
  beginChannelMembershipChange: (serverId: string | null, channelId: string, options?: { preserveRevocation: boolean }) => number
  observeChannelScope: (serverId: string | null, channelId: string, parentChannelId?: string | null) => void
  rememberChannelAccess: (serverId: string | null, channelId: string, parentChannelId?: string | null, options?: { expectGrantEcho?: boolean }) => void
  grantResourcesAccess: (
    serverIds: Iterable<string>,
    channels?: Iterable<{
      serverId: string | null
      channelId: string
      parentChannelId?: string | null
      expectGrantEcho?: boolean
    }>,
  ) => void
  revokeChannelAccess: (serverId: string | null, channelId: string, denialCode?: CommunityApiError["code"]) => string[]
  revokeServerAccess: (serverId: string) => void
  grantServerAccess: (serverId: string) => void
  isChannelAccessRevoked: (channelId: string, serverId?: string | null, parentChannelId?: string) => boolean
  accessConnected: boolean
  disconnectEpoch: number
  connectionStatus: CommunityWsConnectionStatus
  reconnectNow: () => void
  profileViewerId: string | null
  profileAccountEpoch: number
  presenceRevision: number
  presenceByUserId: Map<string, CommunityPresence>
  presenceRevisionsByUserId: Map<string, number>
  botActivityById: Map<string, LiveBotActivity | null>
  botRuntimeById: Map<string, OwnedBotRuntimeEntry>
  botContextUsageById: Map<string, BotContextUsage>
  botRuntimeHydrated: boolean
  hasBotTasks: boolean
  seenMessageIds: Set<string>
  seenDeliveryOperations: Map<string, DeliveryOperationState>

  activateProfileAccount: (viewerId: string | null) => number
  beginPresenceSnapshot: () => PresenceRevisionState
  seedPresence: (
    snapshot: PresenceRevisionState,
    patches: ReadonlyMap<string, CommunityPresence> | readonly [string, CommunityPresence][],
  ) => boolean
  setPresence: (userId: string, presence: CommunityPresence) => boolean
  setPresenceBatch: (
    patches: ReadonlyMap<string, CommunityPresence> | readonly [string, CommunityPresence][],
  ) => boolean
  forgetPresence: (userId: string) => void
  setBotActivity: (userId: string, statusEmoji: string | null, statusText: string | null) => void
  applyBotRuntimeSnapshot: (
    bots: readonly OwnedBotRuntimeEntry[],
  ) => void
  applyBotRuntimeUpdate: (
    bots: readonly OwnedBotRuntimeEntry[],
    removedBotIds?: readonly string[],
  ) => void
  applyBotContextUsage: (
    bots: ReadonlyArray<{ botId: string; contextUsage: BotContextUsage | null }>,
    snapshot?: boolean,
  ) => void
  setHasBotTasks: (hasBotTasks: boolean) => void
  applyBotActivitySnapshot: (
    coveredUserIds: Iterable<string>,
    entries: ReadonlyArray<{ userId: string; statusEmoji: string | null; statusText: string | null }>,
  ) => void
  seedBotActivity: (
    snapshot: PresenceRevisionState,
    entries: ReadonlyArray<{ userId: string; statusEmoji: string | null; statusText: string | null }>,
  ) => boolean
  hasSeenMessage: (id: string) => boolean
  markSeenMessage: (id: string) => void
  observeDeliveryOperation: (
    operationId: string,
    operationDigest: string,
  ) => DeliveryOperationObservationResult
  completeDeliveryOperation: (operationId: string, operationDigest: string) => boolean
  markAccessDisconnected: () => void
  markAccessConnected: () => void
  setConnectionStatus: (status: CommunityWsConnectionStatus) => void
  bindReconnectNow: (reconnectNow: () => void) => void
  reset: () => void
}

const initialState = (): Pick<
  CommunityWsStoreState,
  "profileViewerId" | "profileAccountEpoch" | "presenceRevision"
  | "presenceByUserId" | "presenceRevisionsByUserId" | "botActivityById" | "botRuntimeById"
  | "botContextUsageById" | "botRuntimeHydrated" | "hasBotTasks"
  | "seenMessageIds" | "seenDeliveryOperations"
  | "accessEpoch" | "accessConnected" | "disconnectEpoch" | "channelAccessScopes" | "revokedServerIds" | "serverAccessGenerations"
  | "connectionStatus" | "reconnectNow"
> => ({
  accessEpoch: 0,
  serverAccessGenerations: new Map(),
  channelAccessScopes: new Map(),
  revokedServerIds: new Set(),
  accessConnected: false,
  disconnectEpoch: 0,
  connectionStatus: "connected",
  reconnectNow: NOOP_RECONNECT,
  profileViewerId: null,
  profileAccountEpoch: 0,
  presenceRevision: 0,
  presenceByUserId: new Map(),
  presenceRevisionsByUserId: new Map(),
  botActivityById: new Map(),
  botRuntimeById: new Map(),
  botContextUsageById: new Map(),
  botRuntimeHydrated: false,
  hasBotTasks: false,
  seenMessageIds: new Set(),
  seenDeliveryOperations: new Map(),
})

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
    ({ setState, get }): Omit<CommunityWsStoreState, keyof ReturnType<typeof initialState>> => {
  const commitPresenceNow = () => {
    presenceFlushScheduled = false
    const committedPresence = new Map(livePresenceByUserId)
    livePresenceByUserId = committedPresence
    const changed = pendingChanged
    pendingChanged = new Map()
    setState((state) => ({
      ...state,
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
      commitPresenceNow()
    })
  }

  const writePresence = (
    snapshot: PresenceRevisionState,
    patches: ReadonlyMap<string, CommunityPresence> | readonly [string, CommunityPresence][],
    guardSnapshot: boolean,
    coalesce: boolean,
  ) => {
    const state = get()
    if (
      !snapshot.viewerId
      || snapshot.viewerId !== state.profileViewerId
      || snapshot.accountEpoch !== state.profileAccountEpoch
    ) return false
    const entries = patches instanceof Map ? patches.entries() : patches
    const nextRevision = livePresenceRevision + 1
    let presenceTouched = false
    let revisionTouched = false
    for (const [userId, presence] of entries) {
      const previousRevision = livePresenceRevisions.get(userId) ?? 0
      if (guardSnapshot && previousRevision > snapshot.revision) continue
      if (livePresenceByUserId.get(userId) !== presence) {
        livePresenceByUserId.set(userId, presence)
        pendingChanged.set(userId, presence)
        presenceTouched = true
      }
      if (!guardSnapshot) {
        livePresenceRevisions.set(userId, nextRevision)
        revisionTouched = true
      }
    }
    if (revisionTouched) livePresenceRevision = nextRevision
    if (presenceTouched || revisionTouched) {
      if (coalesce) schedulePresenceFlush()
      else commitPresenceNow()
    }
    return true
  }

  return {
    activateProfileAccount: (viewerId) => {
      const state = get()
      if (state.profileViewerId === viewerId) return state.profileAccountEpoch
      const profileAccountEpoch = state.profileAccountEpoch + 1
      presenceFlushEpoch += 1
      presenceFlushScheduled = false
      livePresenceRevision = 0
      livePresenceByUserId = new Map()
      livePresenceRevisions = new Map()
      liveBotActivityRevision = 0
      liveBotActivityRevisions = new Map()
      pendingChanged = new Map()
      setState((state) => ({ ...state, ...{
        profileViewerId: viewerId,
        profileAccountEpoch,
        accessEpoch: state.accessEpoch + 1,
        disconnectEpoch: 0,
        channelAccessScopes: new Map(),
        serverAccessGenerations: new Map(),
        revokedServerIds: new Set(),
        presenceRevision: 0,
        presenceByUserId: livePresenceByUserId,
        presenceRevisionsByUserId: livePresenceRevisions,
        botActivityById: new Map(),
        botRuntimeById: new Map(),
        botContextUsageById: new Map(),
        botRuntimeHydrated: false,
      } }))
      return profileAccountEpoch
    },

    beginPresenceSnapshot: () => ({
      viewerId: get().profileViewerId,
      accountEpoch: get().profileAccountEpoch,
      revision: livePresenceRevision,
      botActivityRevision: liveBotActivityRevision,
    }),

    seedPresence: (snapshot, patches) => writePresence(snapshot, patches, true, false),
    setPresence: (userId, presence) => writePresence(store.actions.beginPresenceSnapshot(), [[userId, presence]], false, true),
    setPresenceBatch: (patches) => writePresence(store.actions.beginPresenceSnapshot(), patches, false, false),
    forgetPresence: (userId) => {
      livePresenceRevision += 1
      livePresenceByUserId.delete(userId)
      pendingChanged.delete(userId)
      livePresenceRevisions.set(userId, livePresenceRevision)
      liveBotActivityRevision += 1
      liveBotActivityRevisions.set(userId, liveBotActivityRevision)
      const currentState = get()
      if (
        currentState.botActivityById.has(userId)
        || currentState.botRuntimeById.has(userId)
        || currentState.botContextUsageById.has(userId)
      ) {
        const nextActivity = new Map(currentState.botActivityById)
        nextActivity.delete(userId)
        const nextRuntime = new Map(currentState.botRuntimeById)
        nextRuntime.delete(userId)
        const nextContext = new Map(currentState.botContextUsageById)
        nextContext.delete(userId)
        setState((state) => ({
          ...state,
          botActivityById: nextActivity,
          botRuntimeById: nextRuntime,
          botContextUsageById: nextContext,
        }))
      }
      commitPresenceNow()
    },

    setBotActivity: (userId, statusEmoji, statusText) => {
      store.actions.applyBotActivitySnapshot([], [{ userId, statusEmoji, statusText }])
    },

    applyBotRuntimeSnapshot: (bots) => {
      const state = get()
      const nextBots = replaceMapIfChanged(state.botRuntimeById, bots, (e) => e.botId, areBotRuntimeEntriesEqual)
      const clearContext = state.botContextUsageById.size > 0
      if (!nextBots.changed && state.botRuntimeHydrated && !clearContext) return
      setState((prev) => ({
        ...prev,
        botRuntimeById: nextBots.map,
        botRuntimeHydrated: true,
        ...(clearContext ? { botContextUsageById: new Map() } : {}),
      }))
    },

    applyBotRuntimeUpdate: (bots, removedBotIds) => {
      const state = get()
      const current = state.botRuntimeById
      let next: Map<string, OwnedBotRuntimeEntry> | null = null
      const currentContext = state.botContextUsageById
      let nextContext: Map<string, BotContextUsage> | null = null
      for (const botId of removedBotIds ?? []) {
        if ((next ?? current).has(botId)) (next ??= new Map(current)).delete(botId)
        if ((nextContext ?? currentContext).has(botId)) (nextContext ??= new Map(currentContext)).delete(botId)
      }
      for (const entry of bots) {
        if (!areBotRuntimeEntriesEqual((next ?? current).get(entry.botId), entry)) (next ??= new Map(current)).set(entry.botId, entry)
        if (!entry.online && (nextContext ?? currentContext).has(entry.botId)) {
          (nextContext ??= new Map(currentContext)).delete(entry.botId)
        }
      }
      if (next || nextContext) {
        setState((prev) => ({
          ...prev,
          ...(next ? { botRuntimeById: next } : {}),
          ...(nextContext ? { botContextUsageById: nextContext } : {}),
        }))
      }
    },

    applyBotContextUsage: (bots, snapshot) => {
      const current = get().botContextUsageById
      if (snapshot) {
        const nextMap = new Map<string, BotContextUsage>()
        for (const { botId, contextUsage } of bots) {
          if (contextUsage !== null) nextMap.set(botId, contextUsage)
        }
        let changed = nextMap.size !== current.size
        if (!changed) {
          for (const [botId, usage] of nextMap) {
            if (!areBotContextUsagesEqual(current.get(botId), usage)) {
              changed = true
              break
            }
          }
        }
        if (!changed) return
        setState((state) => ({ ...state, botContextUsageById: nextMap }))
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
      if (next) setState((state) => ({ ...state, botContextUsageById: next! }))
    },

    applyBotActivitySnapshot: (coveredUserIds, entries) => {
      const current = get().botActivityById
      let next: Map<string, LiveBotActivity | null> | null = null
      const activeIds = new Set<string>()
      const nextRevision = liveBotActivityRevision + 1
      let revisionTouched = false
      for (const { userId, statusEmoji, statusText } of entries) {
        liveBotActivityRevisions.set(userId, nextRevision)
        revisionTouched = true
        const active = isBotActivityActive(statusEmoji, statusText)
        const prev = (next ?? current).get(userId)
        if (active) {
          activeIds.add(userId)
          if (prev?.statusEmoji !== statusEmoji || prev.statusText !== statusText) (next ??= new Map(current)).set(userId, { statusEmoji, statusText })
        } else if (prev !== null) {
          (next ??= new Map(current)).set(userId, null)
        }
      }
      for (const userId of coveredUserIds) {
        liveBotActivityRevisions.set(userId, nextRevision)
        revisionTouched = true
        if (!activeIds.has(userId) && (next ?? current).get(userId) !== null) (next ??= new Map(current)).set(userId, null)
      }
      if (revisionTouched) liveBotActivityRevision = nextRevision
      if (next) setState((state) => ({ ...state, botActivityById: next! }))
    },

    seedBotActivity: (snapshot, entries) => {
      const state = get()
      if (
        !snapshot.viewerId
        || snapshot.viewerId !== state.profileViewerId
        || snapshot.accountEpoch !== state.profileAccountEpoch
      ) return false
      const current = state.botActivityById
      let next: Map<string, LiveBotActivity | null> | null = null
      for (const { userId, statusEmoji, statusText } of entries) {
        if ((liveBotActivityRevisions.get(userId) ?? 0) > snapshot.botActivityRevision) continue
        const prev = (next ?? current).get(userId)
        if (isBotActivityActive(statusEmoji, statusText)) {
          if (prev?.statusEmoji !== statusEmoji || prev.statusText !== statusText) (next ??= new Map(current)).set(userId, { statusEmoji, statusText })
        } else if (prev !== null) {
          (next ??= new Map(current)).set(userId, null)
        }
      }
      if (next) setState((s) => ({ ...s, botActivityById: next! }))
      return true
    },

  hasSeenMessage: (id) => liveSeenMessageIds.has(id),

  markSeenMessage: (id) => {
    if (liveSeenMessageIds.has(id)) return
    liveSeenMessageIds.add(id)
    if (liveSeenMessageIds.size > SEEN_MESSAGE_MAX) {
      let excess = liveSeenMessageIds.size - SEEN_MESSAGE_TRIM_TO
      for (const oldest of liveSeenMessageIds) {
        liveSeenMessageIds.delete(oldest)
        excess -= 1
        if (excess <= 0) break
      }
    }
  },

  observeDeliveryOperation: (operationId, operationDigest) => {
    const observed = liveSeenDeliveryOperations.get(operationId)
    if (observed !== undefined) {
      if (observed.digest !== operationDigest) return "conflict"
      return observed.completed ? "duplicate" : "retryable"
    }
    liveSeenDeliveryOperations.set(operationId, { digest: operationDigest, completed: false })
    if (liveSeenDeliveryOperations.size > SEEN_DELIVERY_OPERATION_MAX) {
      let excess = liveSeenDeliveryOperations.size - SEEN_DELIVERY_OPERATION_TRIM_TO
      for (const oldestKey of liveSeenDeliveryOperations.keys()) {
        liveSeenDeliveryOperations.delete(oldestKey)
        excess -= 1
        if (excess <= 0) break
      }
    }
    return "new"
  },

  completeDeliveryOperation: (operationId, operationDigest) => {
    const observed = liveSeenDeliveryOperations.get(operationId)
    if (!observed || observed.digest !== operationDigest) return false
    if (observed.completed) return true
    liveSeenDeliveryOperations.set(operationId, { ...observed, completed: true })
    return true
  },

  beginChannelMembershipChange: (serverId, channelId, options) => {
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

  observeChannelScope: (serverId, channelId, parentChannelId) => {
    const previous = get().channelAccessScopes.get(channelId)
    if (previous?.serverId === serverId && (!parentChannelId || previous.parentChannelId === parentChannelId)) return
    const scopes = new Map(get().channelAccessScopes)
    scopes.set(channelId, { generation: 0, revoked: false, ...previous, serverId, ...(parentChannelId ? { parentChannelId } : {}) })
    setState((state) => ({ ...state, ...{ channelAccessScopes: scopes } }))
  },

  rememberChannelAccess: (serverId, channelId, parentChannelId, options) => {
    store.actions.grantResourcesAccess(
      [],
      [{ serverId, channelId, parentChannelId, expectGrantEcho: options?.expectGrantEcho }],
    )
  },

  grantResourcesAccess: (serverIds, channels) => {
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
          if (typeof previous?.pendingSelfCreateGrantUntil === "number" && now <= previous.pendingSelfCreateGrantUntil) {
            pendingSelfCreateGrantUntil = previous.pendingSelfCreateGrantUntil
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
  },

  revokeChannelAccess: (serverId, channelId, denialCode) => {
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
    setState((state) => ({ ...state, ...{ channelAccessScopes: scopes } }))
    return [...affected]
  },

  revokeServerAccess: (serverId) => {
    const revokedServerIds = new Set(get().revokedServerIds).add(serverId)
    const serverAccessGenerations = new Map(get().serverAccessGenerations)
    serverAccessGenerations.set(serverId, (serverAccessGenerations.get(serverId) ?? 0) + 1)
    setState((state) => ({ ...state, ...{ revokedServerIds, serverAccessGenerations, accessEpoch: get().accessEpoch + 1 } }))
  },

  grantServerAccess: (serverId) => {
    store.actions.grantResourcesAccess([serverId])
  },

  isChannelAccessRevoked: (channelId, serverId, parentChannelId) =>
    !communityScopeAllowsAccess(get(), { channelId, serverId, parentChannelId }),

  markAccessDisconnected: () => {
    const current = get()
    let nextScopes: Map<string, ChannelAccessScope> | null = null
    for (const [id, scope] of current.channelAccessScopes) {
      if (scope.pendingSelfCreateGrantUntil === undefined) continue
      const { pendingSelfCreateGrantUntil: _drop, ...rest } = scope
      ;(nextScopes ??= new Map(current.channelAccessScopes)).set(id, rest)
    }
    const clearContext = current.botContextUsageById.size > 0
    if (!current.accessConnected && !nextScopes && !clearContext) return
    setState((state) => ({
      ...state,
      accessConnected: false,
      ...(current.accessConnected ? { disconnectEpoch: state.disconnectEpoch + 1 } : {}),
      ...(nextScopes ? { channelAccessScopes: nextScopes } : {}),
      ...(clearContext ? { botContextUsageById: new Map() } : {}),
    }))
  },

  markAccessConnected: () => setState((state) => ({ ...state, ...{ accessConnected: true } })),

  setConnectionStatus: (connectionStatus) => {
    if (get().connectionStatus === connectionStatus) return
    setState((state) => ({ ...state, ...{ connectionStatus } }))
  },

  setHasBotTasks: (hasBotTasks) => {
    if (get().hasBotTasks === hasBotTasks) return
    setState((state) => ({ ...state, hasBotTasks }))
  },

  bindReconnectNow: (reconnectNow) => setState((state) => ({ ...state, ...{ reconnectNow } })),

    reset: () => {
      presenceFlushEpoch += 1
      presenceFlushScheduled = false
      livePresenceRevision = 0
      livePresenceByUserId = new Map()
      livePresenceRevisions = new Map()
      liveBotActivityRevision = 0
      liveBotActivityRevisions = new Map()
      liveSeenMessageIds = new Set()
      liveSeenDeliveryOperations = new Map()
      pendingChanged = new Map()
      setState((state) => ({ ...state, ...{
        ...initialState(),
        presenceByUserId: livePresenceByUserId,
        presenceRevisionsByUserId: livePresenceRevisions,
        seenMessageIds: liveSeenMessageIds,
        seenDeliveryOperations: liveSeenDeliveryOperations,
        profileAccountEpoch: get().profileAccountEpoch + 1,
      } }))
    },
  }
  })
  store.actions.activateProfileAccount(viewerId)
  return store
}

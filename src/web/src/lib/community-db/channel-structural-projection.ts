"use client"

import { useCallback, useSyncExternalStore } from "react"
import type { CommunityDbRegistry } from "./collections"
import { isCommunityDbCollectionKey, type ChannelRow } from "./schema"
import { readCommunityCollectionRow, readCommunityCollectionRows } from "./write"

type StructuralChannelsSnapshot = {
  readonly data: readonly ChannelRow[] | undefined
  readonly isReady: boolean
}

type ChannelRefRow = Pick<ChannelRow, "id" | "serverId" | "name" | "type">

type StructuralChannelRefSnapshot = {
  readonly data: readonly ChannelRefRow[] | undefined
  readonly isReady: boolean
}

const UNRESOLVED_CHANNELS: StructuralChannelsSnapshot = Object.freeze({
  data: undefined,
  isReady: false,
})

const UNRESOLVED_REFS: StructuralChannelRefSnapshot = Object.freeze({
  data: undefined,
  isReady: false,
})

const EMPTY_ROWS: readonly ChannelRow[] = Object.freeze([])

function arrayShallowEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function channelRowStructurallyEqual(
  a: ChannelRow | undefined,
  b: ChannelRow | undefined,
  ignoreLastMessageAt: boolean,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const keysA = Object.keys(a) as (keyof ChannelRow)[]
  const keysB = Object.keys(b) as (keyof ChannelRow)[]
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]!
    if (ignoreLastMessageAt && key === "lastMessageAt") continue
    const valA = a[key]
    const valB = b[key]
    if (valA === valB) continue
    if (Array.isArray(valA) && Array.isArray(valB) && arrayShallowEqual(valA, valB)) continue
    return false
  }
  for (let i = 0; i < keysB.length; i += 1) {
    const key = keysB[i]!
    if (ignoreLastMessageAt && key === "lastMessageAt") continue
    if (!(key in a) && b[key] !== undefined) return false
  }
  return true
}

function shouldIgnoreLastMessageAtForRoute(row: ChannelRow): boolean {
  return row.type === "text" || row.type === "forum"
}

function channelRowsStructurallyEqual(
  prev: readonly ChannelRow[] | undefined,
  next: readonly ChannelRow[] | undefined,
  mode: "tree" | "sidebar",
): boolean {
  if (prev === next) return true
  if (!prev || !next || prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!
    const b = next[i]!
    const ignoreLastMessageAt = mode === "tree" ? true : a.type !== "thread" && b.type !== "thread"
    if (!channelRowStructurallyEqual(a, b, ignoreLastMessageAt)) return false
  }
  return true
}

function channelRefRowsEqual(
  prev: readonly ChannelRefRow[] | undefined,
  next: readonly ChannelRefRow[] | undefined,
): boolean {
  if (prev === next) return true
  if (!prev || !next || prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!
    const b = next[i]!
    if (a.id !== b.id || a.serverId !== b.serverId || a.name !== b.name || a.type !== b.type) {
      return false
    }
  }
  return true
}

type ChannelIdSub = {
  readonly channelId: string
  readonly listener: () => void
  snapshot: ChannelRow | undefined
}

type ServerChannelsSub = {
  readonly serverId: string
  readonly mode: "tree" | "sidebar"
  readonly listener: () => void
  snapshot: StructuralChannelsSnapshot
}

type RefDirectorySub = {
  readonly listener: () => void
  snapshot: StructuralChannelRefSnapshot
}

class ChannelStructuralHub {
  private readonly byIdSubs = new Map<string, Set<ChannelIdSub>>()
  private readonly byIdPreviews = new Map<string, ChannelRow | undefined>()
  private readonly byServerSubs = new Map<string, Set<ServerChannelsSub>>()
  private readonly byServerPreviews = new Map<string, StructuralChannelsSnapshot>()
  private readonly refSubs = new Set<RefDirectorySub>()
  private refPreview: StructuralChannelRefSnapshot | undefined
  private totalSubs = 0
  private unsubAll: (() => void) | null = null

  constructor(private readonly registry: CommunityDbRegistry) {}

  private readAllChannels(): readonly ChannelRow[] {
    const col = this.registry.collections.channels
    if (col.status === "ready") {
      return col.size === 0 ? EMPTY_ROWS : Array.from(col.values())
    }
    const warm = readCommunityCollectionRows(this.registry, "channels")
    if (col.size === 0) return warm
    const merged = new Map<string, ChannelRow>()
    for (const row of warm) merged.set(row.id, row)
    for (const row of col.values()) merged.set(row.id, row)
    return Array.from(merged.values())
  }

  private readChannelById(channelId: string): ChannelRow | undefined {
    const col = this.registry.collections.channels
    if (col.status === "ready") return col.get(channelId)
    return col.get(channelId) ?? readCommunityCollectionRow(this.registry, "channels", channelId)
  }

  private buildServerSnapshot(
    serverId: string,
    mode: "tree" | "sidebar",
    previous?: StructuralChannelsSnapshot,
  ): StructuralChannelsSnapshot {
    const isReady = this.registry.collections.channels.status === "ready"
    const all = this.readAllChannels()
    const rows: ChannelRow[] = []
    for (let i = 0; i < all.length; i += 1) {
      const row = all[i]!
      if (row.serverId !== serverId) continue
      if (mode === "tree" && row.type === "thread") continue
      rows.push(row)
    }
    const nextData = rows.length === 0 ? EMPTY_ROWS : rows
    if (
      previous
      && previous.isReady === isReady
      && channelRowsStructurallyEqual(previous.data, nextData, mode)
    ) {
      return previous
    }
    return { data: nextData, isReady }
  }

  private buildRefSnapshot(previous?: StructuralChannelRefSnapshot): StructuralChannelRefSnapshot {
    const isReady = this.registry.collections.channels.status === "ready"
    const all = this.readAllChannels()
    const rows: ChannelRefRow[] = []
    for (let i = 0; i < all.length; i += 1) {
      const row = all[i]!
      if (!row.serverId || (row.type !== "text" && row.type !== "forum")) continue
      rows.push({ id: row.id, serverId: row.serverId, name: row.name, type: row.type })
    }
    if (previous && previous.isReady === isReady && channelRefRowsEqual(previous.data, rows)) {
      return previous
    }
    return { data: rows, isReady }
  }

  private notifyById(channelIds: Iterable<string> | null) {
    const ids = channelIds ?? this.byIdSubs.keys()
    for (const channelId of ids) {
      const bucket = this.byIdSubs.get(channelId)
      if (!bucket || bucket.size === 0) continue
      const next = this.readChannelById(channelId)
      for (const sub of bucket) {
        const ignoreLastMessageAt = next !== undefined
          && sub.snapshot !== undefined
          && shouldIgnoreLastMessageAtForRoute(sub.snapshot)
          && shouldIgnoreLastMessageAtForRoute(next)
        if (channelRowStructurallyEqual(sub.snapshot, next, ignoreLastMessageAt)) continue
        sub.snapshot = next
        this.byIdPreviews.set(channelId, next)
        sub.listener()
      }
    }
  }

  private notifyServers(serverIds: Iterable<string> | null) {
    const ids = serverIds ?? this.byServerSubs.keys()
    for (const serverId of ids) {
      const bucket = this.byServerSubs.get(serverId)
      if (!bucket || bucket.size === 0) continue
      for (const sub of bucket) {
        const next = this.buildServerSnapshot(serverId, sub.mode, sub.snapshot)
        if (next === sub.snapshot) continue
        sub.snapshot = next
        this.byServerPreviews.set(`${sub.mode}:${serverId}`, next)
        sub.listener()
      }
    }
  }

  private notifyRefs() {
    if (this.refSubs.size === 0) return
    for (const sub of this.refSubs) {
      const next = this.buildRefSnapshot(sub.snapshot)
      if (next === sub.snapshot) continue
      sub.snapshot = next
      this.refPreview = next
      sub.listener()
    }
  }

  private notifyAll() {
    this.notifyById(null)
    this.notifyServers(null)
    this.notifyRefs()
  }

  private attach() {
    if (this.unsubAll !== null) return
    const { channels } = this.registry.collections
    const chSub = channels.subscribeChanges((batch) => {
      const touchedIds = new Set<string>()
      const touchedServers = new Set<string>()
      let touchAllServers = false
      let touchRefs = false
      for (const change of batch) {
        const prev = change.previousValue
        const next = change.value
        if (
          change.type === "update"
          && prev
          && next
          && shouldIgnoreLastMessageAtForRoute(prev)
          && shouldIgnoreLastMessageAtForRoute(next)
          && channelRowStructurallyEqual(prev, next, true)
        ) {
          continue
        }
        const id = typeof change.key === "string" ? change.key : next?.id
        if (id) touchedIds.add(id)
        const prevServerId = prev?.serverId
        const nextServerId = next?.serverId
        if (prevServerId) touchedServers.add(prevServerId)
        if (nextServerId) touchedServers.add(nextServerId)
        if (!prevServerId && !nextServerId && change.type === "delete") {
          touchAllServers = true
        }
        if (
          change.type === "delete"
          || !prev
          || !next
          || prev.serverId !== next.serverId
          || prev.name !== next.name
          || prev.type !== next.type
        ) {
          touchRefs = true
        }
      }
      if (touchedIds.size > 0) this.notifyById(touchedIds)
      if (touchAllServers) this.notifyServers(null)
      else if (touchedServers.size > 0) this.notifyServers(touchedServers)
      if (touchRefs) this.notifyRefs()
    }, { includeInitialState: false })
    const offStatus = channels.on("status:change", () => this.notifyAll())
    const offQueryCache = this.registry.queryClient.getQueryCache().subscribe((event) => {
      const key = event.query.queryKey
      if (!isCommunityDbCollectionKey(key, this.registry.scopeId, "channels")) return
      if (channels.status !== "ready") this.notifyAll()
    })
    this.unsubAll = () => {
      chSub.unsubscribe()
      offStatus()
      offQueryCache()
      this.byIdPreviews.clear()
      this.byServerPreviews.clear()
      this.refPreview = undefined
    }
    this.notifyAll()
  }

  private detach() {
    this.unsubAll?.()
    this.unsubAll = null
  }

  subscribeById(channelId: string, listener: () => void) {
    const initial = this.getSnapshotById(channelId)
    const sub: ChannelIdSub = { channelId, listener, snapshot: initial }
    let bucket = this.byIdSubs.get(channelId)
    if (!bucket) {
      bucket = new Set()
      this.byIdSubs.set(channelId, bucket)
    }
    bucket.add(sub)
    if (++this.totalSubs === 1) this.attach()
    this.byIdPreviews.set(channelId, sub.snapshot)
    return () => {
      const current = this.byIdSubs.get(channelId)
      if (!current || !current.delete(sub)) return
      if (current.size === 0) {
        this.byIdSubs.delete(channelId)
        this.byIdPreviews.delete(channelId)
      }
      if (--this.totalSubs === 0) this.detach()
    }
  }

  getSnapshotById(channelId: string): ChannelRow | undefined {
    const bucket = this.byIdSubs.get(channelId)
    if (bucket) {
      for (const sub of bucket) return sub.snapshot
    }
    const next = this.readChannelById(channelId)
    const prev = this.byIdPreviews.get(channelId)
    const ignoreLastMessageAt = next !== undefined
      && prev !== undefined
      && shouldIgnoreLastMessageAtForRoute(prev)
      && shouldIgnoreLastMessageAtForRoute(next)
    if (this.byIdPreviews.has(channelId) && channelRowStructurallyEqual(prev, next, ignoreLastMessageAt)) {
      return prev
    }
    this.byIdPreviews.set(channelId, next)
    return next
  }

  subscribeServer(serverId: string, mode: "tree" | "sidebar", listener: () => void) {
    const initial = this.getServerSnapshot(serverId, mode)
    const sub: ServerChannelsSub = { serverId, mode, listener, snapshot: initial }
    let bucket = this.byServerSubs.get(serverId)
    if (!bucket) {
      bucket = new Set()
      this.byServerSubs.set(serverId, bucket)
    }
    bucket.add(sub)
    if (++this.totalSubs === 1) this.attach()
    this.byServerPreviews.set(`${mode}:${serverId}`, sub.snapshot)
    return () => {
      const current = this.byServerSubs.get(serverId)
      if (!current || !current.delete(sub)) return
      if (current.size === 0) {
        this.byServerSubs.delete(serverId)
        this.byServerPreviews.delete(`tree:${serverId}`)
        this.byServerPreviews.delete(`sidebar:${serverId}`)
      }
      if (--this.totalSubs === 0) this.detach()
    }
  }

  getServerSnapshot(serverId: string, mode: "tree" | "sidebar"): StructuralChannelsSnapshot {
    const bucket = this.byServerSubs.get(serverId)
    if (bucket) {
      for (const sub of bucket) {
        if (sub.mode === mode) return sub.snapshot
      }
    }
    const previewKey = `${mode}:${serverId}`
    const next = this.buildServerSnapshot(serverId, mode, this.byServerPreviews.get(previewKey))
    this.byServerPreviews.set(previewKey, next)
    return next
  }

  subscribeRefs(listener: () => void) {
    const initial = this.getRefSnapshot()
    const sub: RefDirectorySub = { listener, snapshot: initial }
    this.refSubs.add(sub)
    if (++this.totalSubs === 1) this.attach()
    this.refPreview = sub.snapshot
    return () => {
      if (!this.refSubs.delete(sub)) return
      if (this.refSubs.size === 0) this.refPreview = undefined
      if (--this.totalSubs === 0) this.detach()
    }
  }

  getRefSnapshot(): StructuralChannelRefSnapshot {
    for (const sub of this.refSubs) return sub.snapshot
    const next = this.buildRefSnapshot(this.refPreview)
    this.refPreview = next
    return next
  }
}

const channelStructuralHubs = new WeakMap<CommunityDbRegistry, ChannelStructuralHub>()
const noopSubscribe = () => () => {}
const getServerUndefined = (): ChannelRow | undefined => undefined
const getServerUnresolvedChannels = (): StructuralChannelsSnapshot => UNRESOLVED_CHANNELS
const getServerUnresolvedRefs = (): StructuralChannelRefSnapshot => UNRESOLVED_REFS

function getChannelStructuralHub(registry: CommunityDbRegistry): ChannelStructuralHub {
  let hub = channelStructuralHubs.get(registry)
  if (!hub) {
    hub = new ChannelStructuralHub(registry)
    channelStructuralHubs.set(registry, hub)
  }
  return hub
}

export function useStructuralRouteChannel(
  registry: CommunityDbRegistry | null,
  channelId: string | null,
): ChannelRow | undefined {
  const hub = registry && channelId ? getChannelStructuralHub(registry) : null
  const subscribe = useCallback(
    (listener: () => void) => (hub && channelId ? hub.subscribeById(channelId, listener) : noopSubscribe()),
    [hub, channelId],
  )
  const getSnapshot = useCallback(
    () => (hub && channelId ? hub.getSnapshotById(channelId) : undefined),
    [hub, channelId],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getServerUndefined)
}

export function useStructuralServerChannels(
  registry: CommunityDbRegistry | null,
  serverId: string | null,
  mode: "tree" | "sidebar",
): StructuralChannelsSnapshot {
  const hub = registry && serverId ? getChannelStructuralHub(registry) : null
  const subscribe = useCallback(
    (listener: () => void) => (hub && serverId ? hub.subscribeServer(serverId, mode, listener) : noopSubscribe()),
    [hub, mode, serverId],
  )
  const getSnapshot = useCallback(
    () => (hub && serverId ? hub.getServerSnapshot(serverId, mode) : UNRESOLVED_CHANNELS),
    [hub, mode, serverId],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getServerUnresolvedChannels)
}

export function useStructuralChannelRefRows(
  registry: CommunityDbRegistry | null,
): readonly ChannelRefRow[] | undefined {
  const hub = registry ? getChannelStructuralHub(registry) : null
  const subscribe = useCallback(
    (listener: () => void) => (hub ? hub.subscribeRefs(listener) : noopSubscribe()),
    [hub],
  )
  const getSnapshot = useCallback(
    () => (hub ? hub.getRefSnapshot() : UNRESOLVED_REFS),
    [hub],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getServerUnresolvedRefs).data
}

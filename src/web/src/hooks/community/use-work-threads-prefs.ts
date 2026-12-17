"use client"

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react"
import type { WorkThreadStatus, WorkThreadSummary } from "@alook/shared"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { registerWorkLifecycleHooks } from "@/lib/community/work/work-lifecycle-hooks"
import { scheduleWorkUndoAction } from "@/lib/community/work/work-undo"
import { isWorkThreadActiveStatus } from "@/lib/community/ws/work-events"

const LOCAL_STORAGE_OWNER_KEY = "community:localStorageOwner"
const COLLAPSE_STORAGE_PREFIX = "alook:work-threads:collapsed:"
const UNREAD_STORAGE_PREFIX = "alook:work-threads:unread:"
const ORDER_STORAGE_PREFIX = "alook:work-threads:order:"

type UnreadStoragePayload = {
  seenAt: Record<string, string>
  unread: Record<string, true>
}

export type WorkSidebarOrderPrefs = {
  projectOrder: string[]
  threadOrderByGroup: Record<string, string[]>
}

type CachedEntry<T> = {
  key: string
  raw: string | null
  value: T
}

const EMPTY_COLLAPSE: Record<string, boolean> = {}
const EMPTY_UNREAD_SET: ReadonlySet<string> = new Set()
const EMPTY_ORDER_PREFS: WorkSidebarOrderPrefs = {
  projectOrder: [],
  threadOrderByGroup: {},
}

const collapseListeners = new Set<() => void>()
const unreadListeners = new Set<() => void>()
const orderListeners = new Set<() => void>()

let cachedOwner: string | null = null
let collapseCache: CachedEntry<Record<string, boolean>> | null = null
let unreadCache: (CachedEntry<UnreadStoragePayload> & { unreadSet: ReadonlySet<string> }) | null = null
let orderCache: CachedEntry<WorkSidebarOrderPrefs> | null = null
let storageListenerAttached = false
const latestThreadMessageAt = new Map<string, string>()

function clearPrefsMemoryCache(): void {
  cachedOwner = null
  collapseCache = null
  unreadCache = null
  orderCache = null
  latestThreadMessageAt.clear()
}

function invalidatePrefsMemoryCache(): void {
  clearPrefsMemoryCache()
  for (const listener of collapseListeners) listener()
  for (const listener of unreadListeners) listener()
  for (const listener of orderListeners) listener()
}

function pickLatestTimestamp(a?: string, b?: string): string | undefined {
  if (a && b) return a > b ? a : b
  return a ?? b
}

function markWorkChannelsReadLocally(
  channelIds: readonly string[] | "all",
  timestamps?: ReadonlyMap<string, string>,
): (() => void) | void {
  const { key, payload } = readUnreadSnapshot()
  const targets = channelIds === "all"
    ? new Set([
        ...Object.keys(payload.unread),
        ...Object.keys(payload.seenAt),
        ...latestThreadMessageAt.keys(),
        ...(timestamps ? timestamps.keys() : []),
      ])
    : new Set(channelIds)
  if (targets.size === 0) return
  const fallbackTs = new Date().toISOString()
  const nextSeenAt = { ...payload.seenAt }
  const nextUnread = { ...payload.unread }
  let changed = false
  for (const channelId of targets) {
    const knownTs = latestThreadMessageAt.get(channelId)
    const providedTs = timestamps?.get(channelId)
    const hadLocalState = Boolean(nextUnread[channelId]) || nextSeenAt[channelId] !== undefined
    if (channelIds !== "all" && !hadLocalState && !knownTs && !providedTs) continue
    if (nextUnread[channelId]) {
      delete nextUnread[channelId]
      changed = true
    }
    const candidateTs = pickLatestTimestamp(knownTs, providedTs) ?? fallbackTs
    if (candidateTs && (!nextSeenAt[channelId] || candidateTs > nextSeenAt[channelId])) {
      nextSeenAt[channelId] = candidateTs
      changed = true
    }
  }
  if (!changed) return
  const previousPayload = payload
  writeUnreadPayload(key, { seenAt: nextSeenAt, unread: nextUnread })
  const writtenRaw = unreadCache?.raw
  return () => {
    const current = readUnreadSnapshot()
    if (current.key !== key || (writtenRaw !== undefined && unreadCache?.raw !== writtenRaw)) return
    writeUnreadPayload(key, previousPayload)
  }
}

registerWorkLifecycleHooks("work-prefs", {
  onResetAccount: invalidatePrefsMemoryCache,
  onInvalidatePrefs: invalidatePrefsMemoryCache,
  onMarkChannelsRead: markWorkChannelsReadLocally,
})

function resolveStorageScope(): string {
  if (typeof window === "undefined") return "default"
  if (cachedOwner !== null) return cachedOwner
  try {
    cachedOwner = window.localStorage.getItem(LOCAL_STORAGE_OWNER_KEY) || "default"
  } catch {
    cachedOwner = "default"
  }
  return cachedOwner
}

function readRawStorage(key: string): string | null {
  if (typeof window === "undefined") return null
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeRawStorageSerialized(key: string, serialized: string): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(key, serialized)
  } catch {
    // Ignore restricted/quota storage errors.
  }
}

function handleWindowStorageEvent(event: StorageEvent): void {
  const eventKey = event.key
  if (eventKey === null || eventKey === LOCAL_STORAGE_OWNER_KEY) {
    invalidatePrefsMemoryCache()
    return
  }
  const owner = resolveStorageScope()
  if (eventKey === `${COLLAPSE_STORAGE_PREFIX}${owner}`) {
    collapseCache = null
    for (const listener of collapseListeners) listener()
  } else if (eventKey === `${UNREAD_STORAGE_PREFIX}${owner}`) {
    unreadCache = null
    for (const listener of unreadListeners) listener()
  } else if (eventKey === `${ORDER_STORAGE_PREFIX}${owner}`) {
    orderCache = null
    for (const listener of orderListeners) listener()
  }
}

function syncWindowStorageListener(): void {
  if (typeof window === "undefined") return
  const total = collapseListeners.size + unreadListeners.size + orderListeners.size
  if (total > 0 && !storageListenerAttached) {
    window.addEventListener("storage", handleWindowStorageEvent)
    storageListenerAttached = true
  } else if (total === 0) {
    if (storageListenerAttached) {
      window.removeEventListener("storage", handleWindowStorageEvent)
      storageListenerAttached = false
    }
    clearPrefsMemoryCache()
  }
}

function parseCollapseOverrides(raw: string | null): Record<string, boolean> {
  if (!raw) return EMPTY_COLLAPSE
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return EMPTY_COLLAPSE
    const out: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v
    }
    return out
  } catch {
    return EMPTY_COLLAPSE
  }
}

function parseUnreadPayload(raw: string | null): UnreadStoragePayload {
  if (!raw) return { seenAt: {}, unread: {} }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { seenAt: {}, unread: {} }
    }
    const obj = parsed as Record<string, unknown>
    const seenAt: Record<string, string> = {}
    if (obj.seenAt && typeof obj.seenAt === "object" && !Array.isArray(obj.seenAt)) {
      for (const [k, v] of Object.entries(obj.seenAt as Record<string, unknown>)) {
        if (typeof v === "string") seenAt[k] = v
      }
    }
    const unread: Record<string, true> = {}
    if (obj.unread && typeof obj.unread === "object" && !Array.isArray(obj.unread)) {
      for (const [k, v] of Object.entries(obj.unread as Record<string, unknown>)) {
        if (v === true) unread[k] = true
      }
    }
    return { seenAt, unread }
  } catch {
    return { seenAt: {}, unread: {} }
  }
}

function getCollapseSnapshot(): Record<string, boolean> {
  const key = `${COLLAPSE_STORAGE_PREFIX}${resolveStorageScope()}`
  if (collapseCache && collapseCache.key === key) {
    return collapseCache.value
  }
  const raw = readRawStorage(key)
  const value = parseCollapseOverrides(raw)
  collapseCache = { key, raw, value }
  return value
}

function subscribeCollapse(notify: () => void): () => void {
  collapseListeners.add(notify)
  syncWindowStorageListener()
  return () => {
    collapseListeners.delete(notify)
    syncWindowStorageListener()
  }
}

function readUnreadSnapshot(): { key: string; payload: UnreadStoragePayload; unreadSet: ReadonlySet<string> } {
  const key = `${UNREAD_STORAGE_PREFIX}${resolveStorageScope()}`
  if (unreadCache && unreadCache.key === key) {
    return { key, payload: unreadCache.value, unreadSet: unreadCache.unreadSet }
  }
  const raw = readRawStorage(key)
  const payload = parseUnreadPayload(raw)
  const keys = Object.keys(payload.unread)
  const unreadSet = keys.length > 0 ? new Set(keys) : EMPTY_UNREAD_SET
  unreadCache = { key, raw, value: payload, unreadSet }
  return { key, payload, unreadSet }
}

function getUnreadSetSnapshot(): ReadonlySet<string> {
  return readUnreadSnapshot().unreadSet
}

function subscribeUnread(notify: () => void): () => void {
  unreadListeners.add(notify)
  syncWindowStorageListener()
  return () => {
    unreadListeners.delete(notify)
    syncWindowStorageListener()
  }
}

function writeUnreadPayload(key: string, payload: UnreadStoragePayload): void {
  const serialized = JSON.stringify(payload)
  writeRawStorageSerialized(key, serialized)
  const keys = Object.keys(payload.unread)
  const unreadSet = keys.length > 0 ? new Set(keys) : EMPTY_UNREAD_SET
  unreadCache = { key, raw: serialized, value: payload, unreadSet }
  for (const listener of unreadListeners) listener()
}

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    if (typeof entry === "string" && entry.length > 0 && !seen.has(entry)) {
      seen.add(entry)
      out.push(entry)
    }
  }
  return out
}

function parseOrderPrefs(raw: string | null): WorkSidebarOrderPrefs {
  if (!raw) return EMPTY_ORDER_PREFS
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return EMPTY_ORDER_PREFS
    const obj = parsed as Record<string, unknown>
    const projectOrder = parseStringArray(obj.projectOrder)
    const threadOrderByGroup: Record<string, string[]> = {}
    if (obj.threadOrderByGroup && typeof obj.threadOrderByGroup === "object" && !Array.isArray(obj.threadOrderByGroup)) {
      for (const [groupKey, list] of Object.entries(obj.threadOrderByGroup as Record<string, unknown>)) {
        const cleaned = parseStringArray(list)
        if (cleaned.length > 0) threadOrderByGroup[groupKey] = cleaned
      }
    }
    if (projectOrder.length === 0 && Object.keys(threadOrderByGroup).length === 0) {
      return EMPTY_ORDER_PREFS
    }
    return { projectOrder, threadOrderByGroup }
  } catch {
    return EMPTY_ORDER_PREFS
  }
}

function getOrderPrefsSnapshot(): WorkSidebarOrderPrefs {
  const key = `${ORDER_STORAGE_PREFIX}${resolveStorageScope()}`
  if (orderCache && orderCache.key === key) {
    return orderCache.value
  }
  const raw = readRawStorage(key)
  const value = parseOrderPrefs(raw)
  orderCache = { key, raw, value }
  return value
}

function subscribeOrderPrefs(notify: () => void): () => void {
  orderListeners.add(notify)
  syncWindowStorageListener()
  return () => {
    orderListeners.delete(notify)
    syncWindowStorageListener()
  }
}

function writeOrderPrefs(next: WorkSidebarOrderPrefs): void {
  const key = `${ORDER_STORAGE_PREFIX}${resolveStorageScope()}`
  const serialized = JSON.stringify(next)
  writeRawStorageSerialized(key, serialized)
  orderCache = { key, raw: serialized, value: next }
  for (const listener of orderListeners) listener()
}

export function useWorkSidebarOrderPrefs() {
  const orderPrefs = useSyncExternalStore(
    subscribeOrderPrefs,
    getOrderPrefsSnapshot,
    () => EMPTY_ORDER_PREFS,
  )

  const setProjectOrder = useCallback((projectIds: readonly string[]) => {
    const current = getOrderPrefsSnapshot()
    const nextProjectOrder = parseStringArray(projectIds)
    if (
      nextProjectOrder.length === current.projectOrder.length
      && nextProjectOrder.every((id, index) => id === current.projectOrder[index])
    ) {
      return
    }
    writeOrderPrefs({
      projectOrder: nextProjectOrder,
      threadOrderByGroup: current.threadOrderByGroup,
    })
  }, [])

  const setThreadGroupOrder = useCallback((groupKey: string, channelIds: readonly string[]) => {
    const current = getOrderPrefsSnapshot()
    const nextGroupOrder = parseStringArray(channelIds)
    const prevGroupOrder = current.threadOrderByGroup[groupKey] ?? []
    if (
      nextGroupOrder.length === prevGroupOrder.length
      && nextGroupOrder.every((id, index) => id === prevGroupOrder[index])
    ) {
      return
    }
    const nextThreadOrderByGroup = { ...current.threadOrderByGroup }
    if (nextGroupOrder.length > 0) nextThreadOrderByGroup[groupKey] = nextGroupOrder
    else delete nextThreadOrderByGroup[groupKey]
    writeOrderPrefs({
      projectOrder: current.projectOrder,
      threadOrderByGroup: nextThreadOrderByGroup,
    })
  }, [])

  return {
    projectOrder: orderPrefs.projectOrder,
    threadOrderByGroup: orderPrefs.threadOrderByGroup,
    setProjectOrder,
    setThreadGroupOrder,
  }
}

export function useWorkProjectCollapseOverrides() {
  const collapseOverrides = useSyncExternalStore(
    subscribeCollapse,
    getCollapseSnapshot,
    () => EMPTY_COLLAPSE,
  )

  const setProjectCollapsed = useCallback((projectId: string, collapsed: boolean) => {
    const current = getCollapseSnapshot()
    if (current[projectId] === collapsed) return
    const key = `${COLLAPSE_STORAGE_PREFIX}${resolveStorageScope()}`
    const next = { ...current, [projectId]: collapsed }
    const serialized = JSON.stringify(next)
    writeRawStorageSerialized(key, serialized)
    collapseCache = { key, raw: serialized, value: next }
    for (const listener of collapseListeners) listener()
  }, [])

  return { collapseOverrides, setProjectCollapsed }
}

export function useWorkThreadUnread(
  threads: readonly WorkThreadSummary[],
  activeChannelId: string | null,
) {
  const unreadChannelIds = useSyncExternalStore(
    subscribeUnread,
    getUnreadSetSnapshot,
    () => EMPTY_UNREAD_SET,
  )
  const prevMetaRef = useRef<Map<string, { status: WorkThreadStatus; archived: boolean }>>(new Map())

  useEffect(() => {
    const { key, payload } = readUnreadSnapshot()
    const nextSeenAt = { ...payload.seenAt }
    const nextUnread = { ...payload.unread }
    let changed = false

    const knownIds = new Set<string>()
    for (const t of threads) {
      knownIds.add(t.channelId)
      const messageTs = t.lastMessageAt
      if (messageTs) latestThreadMessageAt.set(t.channelId, messageTs)
      const prevMeta = prevMetaRef.current.get(t.channelId)
      const prevStatus = prevMeta?.status
      const wasArchived = prevMeta?.archived ?? false
      const isArchived = Boolean(t.archivedAt)

      if (t.channelId === activeChannelId) {
        if (nextUnread[t.channelId]) {
          delete nextUnread[t.channelId]
          changed = true
        }
        const prevSeen = nextSeenAt[t.channelId]
        const nextSeen = messageTs ?? ""
        if (prevSeen === undefined || (messageTs && messageTs > prevSeen)) {
          nextSeenAt[t.channelId] = nextSeen
          changed = true
        }
      } else if (isArchived) {
        if (nextUnread[t.channelId]) {
          delete nextUnread[t.channelId]
          changed = true
        }
        const prevSeen = nextSeenAt[t.channelId]
        const nextSeen = messageTs ?? ""
        if (prevSeen === undefined || (messageTs && messageTs > prevSeen)) {
          nextSeenAt[t.channelId] = nextSeen
          changed = true
        }
      } else if (wasArchived) {
        if (nextUnread[t.channelId]) {
          delete nextUnread[t.channelId]
          changed = true
        }
        const nextSeen = messageTs ?? ""
        if (nextSeenAt[t.channelId] !== nextSeen) {
          nextSeenAt[t.channelId] = nextSeen
          changed = true
        }
      } else if (t.status === "waiting_input") {
        if (nextSeenAt[t.channelId] === undefined) {
          nextSeenAt[t.channelId] = messageTs ?? ""
          changed = true
        }
      } else if (
        prevStatus !== undefined
        && isWorkThreadActiveStatus(prevStatus)
        && !isWorkThreadActiveStatus(t.status)
      ) {
        if (!nextUnread[t.channelId]) {
          nextUnread[t.channelId] = true
          changed = true
        }
      } else {
        const prevSeen = nextSeenAt[t.channelId]
        if (prevSeen === undefined) {
          nextSeenAt[t.channelId] = messageTs ?? ""
          changed = true
        } else if (t.status === "idle" && messageTs && messageTs > prevSeen && !nextUnread[t.channelId]) {
          nextUnread[t.channelId] = true
          changed = true
        }
      }

      prevMetaRef.current.set(t.channelId, { status: t.status, archived: isArchived })
    }

    if (threads.length > 0) {
      for (const id of Object.keys(nextUnread)) {
        if (!knownIds.has(id)) {
          delete nextUnread[id]
          changed = true
        }
      }
      for (const id of Object.keys(nextSeenAt)) {
        if (!knownIds.has(id)) {
          delete nextSeenAt[id]
          changed = true
        }
      }
      for (const id of prevMetaRef.current.keys()) {
        if (!knownIds.has(id)) prevMetaRef.current.delete(id)
      }
    }

    if (changed) {
      writeUnreadPayload(key, { seenAt: nextSeenAt, unread: nextUnread })
    }
  }, [activeChannelId, threads])

  const threadsRef = useLatestRef(threads)
  const markThreadSeen = useCallback((channelId: string) => {
    const { key, payload } = readUnreadSnapshot()
    const thread = threadsRef.current.find((t) => t.channelId === channelId)
    const nextSeen = thread ? (thread.lastMessageAt ?? "") : (payload.seenAt[channelId] ?? "")
    if (!payload.unread[channelId] && payload.seenAt[channelId] === nextSeen) {
      return
    }
    const nextSeenAt = { ...payload.seenAt, [channelId]: nextSeen }
    const nextUnread = { ...payload.unread }
    delete nextUnread[channelId]
    writeUnreadPayload(key, { seenAt: nextSeenAt, unread: nextUnread })
  }, [threadsRef])

  return { unreadChannelIds, markThreadSeen }
}

export function useWorkUndoAction() {
  return { scheduleUndo: scheduleWorkUndoAction }
}

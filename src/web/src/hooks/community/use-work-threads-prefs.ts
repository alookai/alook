"use client"

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react"
import { toast } from "sonner"
import type { WorkThreadStatus, WorkThreadSummary } from "@alook/shared"
import { isWorkThreadActiveStatus } from "@/lib/community/ws/work-events"

const LOCAL_STORAGE_OWNER_KEY = "community:localStorageOwner"
const COLLAPSE_STORAGE_PREFIX = "alook:work-threads:collapsed:"
const UNREAD_STORAGE_PREFIX = "alook:work-threads:unread:"
const UNDO_TIMEOUT_MS = 5_000

type UnreadStoragePayload = {
  seenAt: Record<string, string>
  unread: Record<string, true>
}

const EMPTY_COLLAPSE: Record<string, boolean> = {}
const EMPTY_UNREAD_SET: ReadonlySet<string> = new Set()

const collapseListeners = new Set<() => void>()
const unreadListeners = new Set<() => void>()

let cachedCollapseKey = ""
let cachedCollapseRaw: string | null = null
let cachedCollapseVal: Record<string, boolean> = EMPTY_COLLAPSE

let cachedUnreadKey = ""
let cachedUnreadRaw: string | null = null
let cachedUnreadPayload: UnreadStoragePayload = { seenAt: {}, unread: {} }
let cachedUnreadSet: ReadonlySet<string> = EMPTY_UNREAD_SET

function resolveStorageScope(): string {
  if (typeof window === "undefined") return "default"
  try {
    return window.localStorage.getItem(LOCAL_STORAGE_OWNER_KEY) || "default"
  } catch {
    return "default"
  }
}

function readRawStorage(key: string): string | null {
  if (typeof window === "undefined") return null
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeRawStorage(key: string, value: unknown): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Ignore restricted/quota storage errors.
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
  const raw = readRawStorage(key)
  if (key === cachedCollapseKey && raw === cachedCollapseRaw) {
    return cachedCollapseVal
  }
  cachedCollapseKey = key
  cachedCollapseRaw = raw
  cachedCollapseVal = parseCollapseOverrides(raw)
  return cachedCollapseVal
}

function subscribeCollapse(notify: () => void): () => void {
  collapseListeners.add(notify)
  const onStorage = (event: StorageEvent) => {
    const key = `${COLLAPSE_STORAGE_PREFIX}${resolveStorageScope()}`
    if (event.key === null || event.key === key) notify()
  }
  window.addEventListener("storage", onStorage)
  return () => {
    collapseListeners.delete(notify)
    window.removeEventListener("storage", onStorage)
  }
}

function readUnreadSnapshot(): { key: string; payload: UnreadStoragePayload; unreadSet: ReadonlySet<string> } {
  const key = `${UNREAD_STORAGE_PREFIX}${resolveStorageScope()}`
  const raw = readRawStorage(key)
  if (key === cachedUnreadKey && raw === cachedUnreadRaw) {
    return { key, payload: cachedUnreadPayload, unreadSet: cachedUnreadSet }
  }
  const payload = parseUnreadPayload(raw)
  cachedUnreadKey = key
  cachedUnreadRaw = raw
  cachedUnreadPayload = payload
  const keys = Object.keys(payload.unread)
  cachedUnreadSet = keys.length > 0 ? new Set(keys) : EMPTY_UNREAD_SET
  return { key, payload, unreadSet: cachedUnreadSet }
}

function getUnreadSetSnapshot(): ReadonlySet<string> {
  return readUnreadSnapshot().unreadSet
}

function subscribeUnread(notify: () => void): () => void {
  unreadListeners.add(notify)
  const onStorage = (event: StorageEvent) => {
    const key = `${UNREAD_STORAGE_PREFIX}${resolveStorageScope()}`
    if (event.key === null || event.key === key) notify()
  }
  window.addEventListener("storage", onStorage)
  return () => {
    unreadListeners.delete(notify)
    window.removeEventListener("storage", onStorage)
  }
}

function writeUnreadPayload(key: string, payload: UnreadStoragePayload): void {
  writeRawStorage(key, payload)
  cachedUnreadKey = key
  cachedUnreadRaw = readRawStorage(key)
  cachedUnreadPayload = payload
  const keys = Object.keys(payload.unread)
  cachedUnreadSet = keys.length > 0 ? new Set(keys) : EMPTY_UNREAD_SET
  for (const listener of unreadListeners) listener()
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
    writeRawStorage(key, next)
    cachedCollapseKey = key
    cachedCollapseRaw = readRawStorage(key)
    cachedCollapseVal = next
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

  const markThreadSeen = useCallback((channelId: string) => {
    const { key, payload } = readUnreadSnapshot()
    const thread = threads.find((t) => t.channelId === channelId)
    const nextSeen = thread ? (thread.lastMessageAt ?? "") : (payload.seenAt[channelId] ?? "")
    const nextSeenAt = { ...payload.seenAt, [channelId]: nextSeen }
    const nextUnread = { ...payload.unread }
    delete nextUnread[channelId]
    writeUnreadPayload(key, { seenAt: nextSeenAt, unread: nextUnread })
  }, [threads])

  return { unreadChannelIds, markThreadSeen }
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true
  return Boolean(target.closest('[contenteditable]:not([contenteditable="false"]), .ProseMirror'))
}

type PendingUndoEntry = {
  id: number
  toastId: string | number
  onUndo: () => void
  timer: number
}

let activeUndoEntry: PendingUndoEntry | null = null
let undoSeq = 0
let undoKeydownAttached = false

function handleUndoKeyDown(event: KeyboardEvent): void {
  if (event.defaultPrevented) return
  if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return
  if (event.key.toLowerCase() !== "z") return
  if (isEditableKeyboardTarget(event.target)) return
  if (!activeUndoEntry) return
  event.preventDefault()
  executePendingUndo()
}

function attachUndoKeydown(): void {
  if (typeof window === "undefined" || undoKeydownAttached) return
  window.addEventListener("keydown", handleUndoKeyDown)
  undoKeydownAttached = true
}

function detachUndoKeydown(): void {
  if (typeof window === "undefined" || !undoKeydownAttached) return
  window.removeEventListener("keydown", handleUndoKeyDown)
  undoKeydownAttached = false
}

function clearPendingUndo(entryId?: number, dismissToast = false): void {
  const current = activeUndoEntry
  if (!current) return
  if (entryId !== undefined && current.id !== entryId) return
  window.clearTimeout(current.timer)
  activeUndoEntry = null
  detachUndoKeydown()
  if (dismissToast) {
    toast.dismiss(current.toastId)
  }
}

function executePendingUndo(entryId?: number): void {
  const current = activeUndoEntry
  if (!current) return
  if (entryId !== undefined && current.id !== entryId) return
  window.clearTimeout(current.timer)
  activeUndoEntry = null
  detachUndoKeydown()
  toast.dismiss(current.toastId)
  current.onUndo()
}

function scheduleGlobalUndo(label: string, onUndo: () => void): void {
  clearPendingUndo(undefined, true)
  const id = undoSeq + 1
  undoSeq = id
  const timer = window.setTimeout(() => {
    clearPendingUndo(id)
  }, UNDO_TIMEOUT_MS)
  const toastId = toast(label, {
    duration: UNDO_TIMEOUT_MS,
    action: {
      label: "Undo",
      onClick: () => executePendingUndo(id),
    },
    onDismiss: () => clearPendingUndo(id),
    onAutoClose: () => clearPendingUndo(id),
  })
  activeUndoEntry = { id, toastId, onUndo, timer }
  attachUndoKeydown()
}

export function useWorkUndoAction() {
  return { scheduleUndo: scheduleGlobalUndo }
}

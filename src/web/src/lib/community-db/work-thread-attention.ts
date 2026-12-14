"use client"

import { useMemo } from "react"
import { eq, useLiveQuery } from "@tanstack/react-db"
import { createStore, useSelector } from "@tanstack/react-store"
import type { AttentionIncludedWorkThread } from "@alook/shared"
import type { CommunityDbRegistry } from "./collections"
import { useOptionalCommunityDbRegistry } from "./projections"
import { communityCollectionQuery } from "./queries"
import type { AttentionScopeRow } from "./schema"

const EMPTY_SCOPES: readonly AttentionScopeRow[] = Object.freeze([])
const EMPTY_INCLUDED_WORK_THREADS: ReadonlyMap<string, AttentionIncludedWorkThread> = new Map()
const absentIncludedWorkThreadsStore = createStore<ReadonlyMap<string, AttentionIncludedWorkThread>>(
  EMPTY_INCLUDED_WORK_THREADS,
)

const includedWorkThreadsStores = new WeakMap<
  CommunityDbRegistry,
  ReturnType<typeof createStore<ReadonlyMap<string, AttentionIncludedWorkThread>>>
>()

function getIncludedWorkThreadsStore(registry: CommunityDbRegistry) {
  let store = includedWorkThreadsStores.get(registry)
  if (store) return store
  store = createStore<ReadonlyMap<string, AttentionIncludedWorkThread>>(EMPTY_INCLUDED_WORK_THREADS)
  includedWorkThreadsStores.set(registry, store)
  const original = store
  const retire = registry.runtime.lifecycle.subscribe(() => {
    if (registry.runtime.lifecycle.get().active) return
    original.setState(() => EMPTY_INCLUDED_WORK_THREADS)
    includedWorkThreadsStores.delete(registry)
    retire.unsubscribe()
  })
  return store
}

function workThreadsEqual(
  left: AttentionIncludedWorkThread,
  right: AttentionIncludedWorkThread,
): boolean {
  return (
    left.channelId === right.channelId
    && left.projectId === right.projectId
    && left.machineId === right.machineId
    && left.title === right.title
    && left.status === right.status
    && left.lastMessageAt === right.lastMessageAt
    && left.lastUnreadSeq === right.lastUnreadSeq
    && left.unreadCount === right.unreadCount
    && left.pendingInput?.requestId === right.pendingInput?.requestId
    && left.pendingInput?.turnId === right.pendingInput?.turnId
    && left.pendingInput?.kind === right.pendingInput?.kind
    && left.pendingInput?.title === right.pendingInput?.title
  )
}

export function replaceIncludedWorkThreads(
  registry: CommunityDbRegistry,
  workThreads: readonly AttentionIncludedWorkThread[],
): void {
  const store = getIncludedWorkThreadsStore(registry)
  const current = store.get()
  if (
    current.size === workThreads.length
    && workThreads.every((row) => {
      const existing = current.get(row.channelId)
      return existing !== undefined && workThreadsEqual(existing, row)
    })
  ) {
    return
  }
  const next = new Map<string, AttentionIncludedWorkThread>()
  for (const row of workThreads) {
    next.set(row.channelId, row)
  }
  store.setState(() => next)
}

export function removeIncludedWorkThreads(
  registry: CommunityDbRegistry,
  channelIds: ReadonlySet<string>,
): void {
  if (channelIds.size === 0) return
  const store = includedWorkThreadsStores.get(registry)
  if (!store) return
  const current = store.get()
  let changed = false
  for (const id of channelIds) {
    if (current.has(id)) {
      changed = true
      break
    }
  }
  if (!changed) return
  const next = new Map<string, AttentionIncludedWorkThread>()
  for (const [id, row] of current) {
    if (!channelIds.has(id)) next.set(id, row)
  }
  store.setState(() => next)
}

export function getIncludedWorkThreads(
  registry: CommunityDbRegistry | null,
): ReadonlyMap<string, AttentionIncludedWorkThread> {
  if (!registry) return EMPTY_INCLUDED_WORK_THREADS
  return includedWorkThreadsStores.get(registry)?.get() ?? EMPTY_INCLUDED_WORK_THREADS
}

export type WorkThreadAttentionProjection = {
  needsInput: readonly AttentionScopeRow[]
  completed: readonly AttentionScopeRow[]
  needsInputCount: number
  completedUnreadCount: number
  unreadCount: number
  hasAttention: boolean
}

export function projectWorkThreadAttention(
  scopes: readonly AttentionScopeRow[],
): WorkThreadAttentionProjection {
  const needsInput: AttentionScopeRow[] = []
  const completed: AttentionScopeRow[] = []
  for (const scope of scopes) {
    if (scope.kind !== "work_thread") continue
    if (scope.needsInput) {
      needsInput.push(scope)
      continue
    }
    const hasUnread = scope.ordinaryUnread || Boolean(scope.passiveUnread) || scope.attentionCount > 0
    if (hasUnread) {
      completed.push(scope)
    }
  }
  const needsInputCount = needsInput.length
  const completedUnreadCount = completed.length
  const unreadCount = needsInputCount + completedUnreadCount
  return {
    needsInput,
    completed,
    needsInputCount,
    completedUnreadCount,
    unreadCount,
    hasAttention: unreadCount > 0,
  }
}

export function useWorkThreadAttentionScopes(enabled = true): readonly AttentionScopeRow[] {
  const registry = useOptionalCommunityDbRegistry()
  const hasCollection = Boolean(registry?.collections?.attentionScopes)
  const { data } = useLiveQuery(
    communityCollectionQuery(
      hasCollection ? registry : null,
      "attentionScopes",
      ({ row }) => eq(row.kind, "work_thread"),
      enabled && hasCollection,
      ["work_thread"],
    ),
  )
  return (data as AttentionScopeRow[] | undefined) ?? EMPTY_SCOPES
}

export function useIncludedWorkThreads(): ReadonlyMap<string, AttentionIncludedWorkThread> {
  const registry = useOptionalCommunityDbRegistry()
  const store = registry ? getIncludedWorkThreadsStore(registry) : absentIncludedWorkThreadsStore
  return useSelector(store, (state) => state)
}

export function useWorkbenchRailBadge(enabled = true) {
  const scopes = useWorkThreadAttentionScopes(enabled)
  return useMemo(() => {
    const projected = projectWorkThreadAttention(scopes)
    return {
      unreadCount: projected.unreadCount,
      needsInputCount: projected.needsInputCount,
      completedUnreadCount: projected.completedUnreadCount,
      hasAttention: projected.hasAttention,
    }
  }, [scopes])
}

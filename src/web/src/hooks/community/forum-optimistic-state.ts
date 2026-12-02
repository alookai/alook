import { useMemo } from "react"
import { createStore, useSelector, type Store } from "@tanstack/react-store"
import type { QueryClient } from "@tanstack/react-query"
import { compareAsciiSqliteBinary, FORUM_ARCHIVE_TAG } from "@alook/shared"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { communityKeys } from "@/lib/query-keys"
import type { ForumTagsSnapshot } from "@/lib/community/page-list-persistence"
import type { CommunityRuntime } from "@/stores/community/runtime-owner"

type OptimisticForumTagCommand = {
  commandId: number
  serverId: string
  forumChannelId: string
  threadId: string
  openerMessageId: string
  baselineTags: readonly string[]
  baselineArchived: boolean
  addedTags: readonly string[]
  countDelta: -1 | 0 | 1
}

type OptimisticForumState = {
  entries: ReadonlyMap<string, OptimisticForumTagCommand>
  nextCommandId: number
}

const EMPTY_STATE: OptimisticForumState = {
  entries: new Map(),
  nextCommandId: 1,
}
const ABSENT_STORE = createStore<OptimisticForumState>(EMPTY_STATE)
const EMPTY_TAGS: readonly string[] = []
const EMPTY_DELTAS: Readonly<Record<string, number>> = {}

const optimisticStores = new WeakMap<CommunityRuntime, Store<OptimisticForumState>>()

function getOptimisticStore(runtime: CommunityRuntime): Store<OptimisticForumState> {
  let store = optimisticStores.get(runtime)
  if (!store) {
    store = createStore<OptimisticForumState>({
      entries: new Map(),
      nextCommandId: 1,
    })
    optimisticStores.set(runtime, store)
    runtime.lifecycle.subscribe((state) => {
      if (!state.active && store!.get().entries.size > 0) {
        store!.setState((current) => ({ ...current, entries: new Map() }))
      }
    })
  }
  return store
}

function threadEntryKey(serverId: string, forumChannelId: string, threadId: string): string {
  return `${serverId}\0${forumChannelId}\0${threadId}`
}

function normalizeTagList(tags: readonly string[]): string[] {
  return [...new Set(tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean))]
}

export function mergeOptimisticForumTags(
  baseTags: readonly string[],
  addedTags: readonly string[],
): string[] {
  if (addedTags.length === 0) return baseTags as string[]
  const baseSet = new Set(baseTags)
  let hasNew = false
  for (const tag of addedTags) {
    if (!baseSet.has(tag)) {
      hasNew = true
      break
    }
  }
  if (!hasNew) return baseTags as string[]
  return [...new Set([...baseTags, ...addedTags])].sort((a, b) => compareAsciiSqliteBinary(a, b))
}

export function applyOptimisticForumPostCountDeltas(
  counts: Record<string, number> | undefined,
  deltas: Readonly<Record<string, number>>,
): Record<string, number> | undefined {
  if (!counts) return counts
  let next: Record<string, number> | null = null
  for (const [channelId, delta] of Object.entries(deltas)) {
    if (delta === 0) continue
    const base = counts[channelId]
    if (typeof base !== "number") continue
    const adjusted = Math.max(0, base + delta)
    if (adjusted === base) continue
    next ??= { ...counts }
    next[channelId] = adjusted
  }
  return next ?? counts
}

export type OptimisticForumTagHandle = {
  baselineArchived: boolean
  rollback: () => void
  settle: (
    settledTags: readonly string[],
    options: { reconcileForumTags: boolean; reconcilePostCounts: boolean },
  ) => void
}

const NOOP_HANDLE: OptimisticForumTagHandle = {
  baselineArchived: false,
  rollback: () => {},
  settle: () => {},
}

export function beginOptimisticForumTagCommand(
  queryClient: QueryClient,
  input: {
    serverId: string
    forumChannelId: string
    threadId: string
    openerMessageId: string
    currentTags: readonly string[]
    nextTags: readonly string[]
  },
): OptimisticForumTagHandle {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry || !registry.runtime.lifecycle.get().active) return NOOP_HANDLE

  const store = getOptimisticStore(registry.runtime)
  const key = threadEntryKey(input.serverId, input.forumChannelId, input.threadId)
  const existing = store.get().entries.get(key)
  const baselineTags = existing && existing.openerMessageId === input.openerMessageId
    ? existing.baselineTags
    : normalizeTagList(input.currentTags)
  const baselineSet = new Set(baselineTags)
  const baselineArchived = baselineSet.has(FORUM_ARCHIVE_TAG)
  const normalizedNext = normalizeTagList(input.nextTags)
  const addedTags = normalizedNext.filter((tag) => !baselineSet.has(tag))
  const nextArchived = normalizedNext.includes(FORUM_ARCHIVE_TAG)
  const countDelta: -1 | 0 | 1 = nextArchived === baselineArchived ? 0 : nextArchived ? -1 : 1

  const commandId = store.get().nextCommandId
  const entry: OptimisticForumTagCommand = {
    commandId,
    serverId: input.serverId,
    forumChannelId: input.forumChannelId,
    threadId: input.threadId,
    openerMessageId: input.openerMessageId,
    baselineTags,
    baselineArchived,
    addedTags,
    countDelta,
  }
  store.setState((state) => {
    const nextEntries = new Map(state.entries)
    nextEntries.set(key, entry)
    return { entries: nextEntries, nextCommandId: commandId + 1 }
  })

  let finished = false
  const removeIfCurrent = () => {
    if (finished) return false
    finished = true
    const current = store.get().entries.get(key)
    if (current?.commandId !== commandId) return false
    store.setState((state) => {
      if (state.entries.get(key)?.commandId !== commandId) return state
      const nextEntries = new Map(state.entries)
      nextEntries.delete(key)
      return { ...state, entries: nextEntries }
    })
    return true
  }

  return {
    baselineArchived,
    rollback: () => {
      removeIfCurrent()
    },
    settle: (settledTags, options) => {
      const current = store.get().entries.get(key)
      if (finished || current?.commandId !== commandId) {
        finished = true
        return
      }
      const normalizedSettled = normalizeTagList(settledTags)
      if (options.reconcilePostCounts) {
        const settledArchived = normalizedSettled.includes(FORUM_ARCHIVE_TAG)
        const settledDelta = settledArchived === baselineArchived ? 0 : settledArchived ? -1 : 1
        if (settledDelta !== 0) {
          queryClient.setQueryData<Record<string, number>>(
            communityKeys.forumPostCounts(input.serverId),
            (counts) => {
              if (!counts || typeof counts[input.forumChannelId] !== "number") return counts
              return {
                ...counts,
                [input.forumChannelId]: Math.max(0, counts[input.forumChannelId] + settledDelta),
              }
            },
          )
        }
      }
      if (options.reconcileForumTags) {
        const confirmedAdded = normalizedSettled.filter((tag) => !baselineSet.has(tag))
        if (confirmedAdded.length > 0) {
          queryClient.setQueryData<ForumTagsSnapshot>(
            communityKeys.forumTags(input.forumChannelId),
            (snapshot) => {
              if (!snapshot) return snapshot
              const merged = mergeOptimisticForumTags(snapshot.tags, confirmedAdded)
              return merged === snapshot.tags ? snapshot : { ...snapshot, tags: merged }
            },
          )
        }
      }
      removeIfCurrent()
    },
  }
}

export function useOptimisticForumAddedTags(
  serverId: string | null,
  forumChannelId: string | null,
): readonly string[] {
  const registry = useOptionalCommunityDbRegistry()
  const store = registry ? getOptimisticStore(registry.runtime) : ABSENT_STORE
  const entries = useSelector(store, (state) => state.entries)
  return useMemo(() => {
    if (!forumChannelId || entries.size === 0) return EMPTY_TAGS
    const added: string[] = []
    for (const entry of entries.values()) {
      if (entry.forumChannelId !== forumChannelId) continue
      if (serverId !== null && entry.serverId !== serverId) continue
      for (const tag of entry.addedTags) added.push(tag)
    }
    return added.length > 0 ? [...new Set(added)] : EMPTY_TAGS
  }, [entries, forumChannelId, serverId])
}

export function useOptimisticForumPostCountDeltas(
  serverId: string,
): Readonly<Record<string, number>> {
  const registry = useOptionalCommunityDbRegistry()
  const store = registry ? getOptimisticStore(registry.runtime) : ABSENT_STORE
  const entries = useSelector(store, (state) => state.entries)
  return useMemo(() => {
    if (!serverId || entries.size === 0) return EMPTY_DELTAS
    let deltas: Record<string, number> | null = null
    for (const entry of entries.values()) {
      if (entry.serverId !== serverId || entry.countDelta === 0) continue
      deltas ??= {}
      deltas[entry.forumChannelId] = (deltas[entry.forumChannelId] ?? 0) + entry.countDelta
    }
    return deltas ?? EMPTY_DELTAS
  }, [entries, serverId])
}

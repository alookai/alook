"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"

const MAX_REMEMBERED_FOLD_GROUPS = 500

export function createRememberedFoldStore(): Set<string> {
  const store = new Set<string>()
  registerAccountStorageResetListener(() => {
    store.clear()
  })
  return store
}

function readRememberedGroups(store: ReadonlySet<string>, scopeKey: string): ReadonlySet<string> {
  const prefix = `${scopeKey}:`
  const matched = new Set<string>()
  for (const entry of store) {
    if (entry.startsWith(prefix)) matched.add(entry.slice(prefix.length))
  }
  return matched
}

function clearRememberedScope(store: Set<string>, scopeKey: string): void {
  const prefix = `${scopeKey}:`
  for (const entry of [...store]) {
    if (entry.startsWith(prefix)) store.delete(entry)
  }
}

function setRememberedGroup(store: Set<string>, scopeKey: string, groupId: string, expanded: boolean): void {
  const key = `${scopeKey}:${groupId}`
  if (!expanded) {
    store.delete(key)
    return
  }
  store.delete(key)
  store.add(key)
  if (store.size > MAX_REMEMBERED_FOLD_GROUPS) {
    const oldest = store.values().next().value
    if (oldest !== undefined) store.delete(oldest)
  }
}

export function useRememberedFoldGroups(
  store: Set<string>,
  scopeKey: string,
  autoExpandGroupKey: string | null = null,
  singleOpen = false,
) {
  const [state, setState] = useState<{
    scopeKey: string
    groups: ReadonlySet<string>
    autoExpandedKey: string | null
  }>(() => ({ scopeKey, groups: readRememberedGroups(store, scopeKey), autoExpandedKey: null }))

  const baseGroups = useMemo(
    () => (state.scopeKey === scopeKey ? state.groups : readRememberedGroups(store, scopeKey)),
    [scopeKey, state, store],
  )
  const autoKey = autoExpandGroupKey ? `${scopeKey}:${autoExpandGroupKey}` : null
  const needsAutoExpand = Boolean(autoKey && autoExpandGroupKey && state.autoExpandedKey !== autoKey)

  // Adjust React state on prop change without mutating the external module store during render.
  let groups = baseGroups
  if (needsAutoExpand && autoExpandGroupKey && autoKey) {
    const next = singleOpen ? new Set<string>() : new Set(baseGroups)
    next.add(autoExpandGroupKey)
    groups = next
    setState({ scopeKey, groups: next, autoExpandedKey: autoKey })
  }

  useEffect(() => {
    if (!autoExpandGroupKey) return
    if (singleOpen) clearRememberedScope(store, scopeKey)
    setRememberedGroup(store, scopeKey, autoExpandGroupKey, true)
  }, [autoExpandGroupKey, scopeKey, singleOpen, store])

  const toggleGroup = useCallback((groupId: string, memberIds?: readonly string[]) => {
    setState((prev) => {
      const base = prev.scopeKey === scopeKey ? prev.groups : readRememberedGroups(store, scopeKey)
      const next = new Set(base)
      const ids = memberIds && memberIds.length > 0 ? memberIds : [groupId]
      if (ids.some((id) => next.has(id))) {
        for (const id of ids) {
          next.delete(id)
          setRememberedGroup(store, scopeKey, id, false)
        }
      } else {
        if (singleOpen) {
          next.clear()
          clearRememberedScope(store, scopeKey)
        }
        next.add(groupId)
        setRememberedGroup(store, scopeKey, groupId, true)
      }
      return { scopeKey, groups: next, autoExpandedKey: prev.scopeKey === scopeKey ? prev.autoExpandedKey : null }
    })
  }, [scopeKey, singleOpen, store])

  const expandGroup = useCallback((groupKey: string) => {
    setState((prev) => {
      const base = prev.scopeKey === scopeKey ? prev.groups : readRememberedGroups(store, scopeKey)
      if (base.has(groupKey) && (!singleOpen || base.size === 1)) {
        return prev.scopeKey === scopeKey ? prev : { scopeKey, groups: base, autoExpandedKey: null }
      }
      const next = singleOpen ? new Set<string>() : new Set(base)
      if (singleOpen) clearRememberedScope(store, scopeKey)
      next.add(groupKey)
      setRememberedGroup(store, scopeKey, groupKey, true)
      return { scopeKey, groups: next, autoExpandedKey: prev.scopeKey === scopeKey ? prev.autoExpandedKey : null }
    })
  }, [scopeKey, singleOpen, store])

  return { groups, toggleGroup, expandGroup }
}

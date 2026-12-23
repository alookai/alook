"use client"

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react"

const MAX_SURFACE_STATES = 128

export class SurfaceState {
  readonly values = new Map<string, unknown>()
  private readonly listeners = new Set<() => void>()
  mountCount = 0

  init(key: string, initialValue: unknown): unknown {
    if (!this.values.has(key)) this.values.set(key, initialValue)
    return this.values.get(key)
  }

  get(key: string): unknown {
    return this.values.get(key)
  }

  set(key: string, next: unknown): void {
    const prev = this.values.get(key)
    const resolved = typeof next === "function" ? (next as (current: unknown) => unknown)(prev) : next
    if (Object.is(prev, resolved) && this.values.has(key)) return
    this.values.set(key, resolved)
    for (const listener of this.listeners) listener()
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}

const surfaceStore = new Map<string, SurfaceState>()

function evictUnmountedLru(): void {
  if (surfaceStore.size <= MAX_SURFACE_STATES) return
  for (const [key, state] of surfaceStore) {
    if (surfaceStore.size <= MAX_SURFACE_STATES) break
    if (state.mountCount <= 0) surfaceStore.delete(key)
  }
}

export function peekOrCreateSurfaceState(surfaceKey: string): SurfaceState {
  let state = surfaceStore.get(surfaceKey)
  if (state) {
    surfaceStore.delete(surfaceKey)
    surfaceStore.set(surfaceKey, state)
  } else {
    state = new SurfaceState()
    surfaceStore.set(surfaceKey, state)
    evictUnmountedLru()
  }
  return state
}

export function acquireSurfaceState(surfaceKey: string): SurfaceState {
  const state = peekOrCreateSurfaceState(surfaceKey)
  state.mountCount += 1
  evictUnmountedLru()
  return state
}

export function releaseSurfaceState(surfaceKey: string): void {
  const state = surfaceStore.get(surfaceKey)
  if (!state) return
  state.mountCount = Math.max(0, state.mountCount - 1)
  evictUnmountedLru()
}

export function useGenUiSurfaceState(surfaceKey: string): { surfaceState: SurfaceState; revision: number } {
  const surfaceState = useMemo(() => peekOrCreateSurfaceState(surfaceKey), [surfaceKey])
  const revisionRef = useRef(0)

  useEffect(() => {
    acquireSurfaceState(surfaceKey)
    return () => { releaseSurfaceState(surfaceKey) }
  }, [surfaceKey])

  const subscribe = useCallback(
    (onStoreChange: () => void) => surfaceState.subscribe(() => {
      revisionRef.current += 1
      onStoreChange()
    }),
    [surfaceState],
  )

  return { surfaceState, revision: useSyncExternalStore(subscribe, () => revisionRef.current, () => 0) }
}
